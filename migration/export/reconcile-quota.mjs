#!/usr/bin/env node
/**
 * 切换后对账：把旧实例的当前余额与新库逐人比对。
 * 规则：新库余额应等于「旧库余额 + 切换后在新系统发放并已领取的次数」。
 * 差异会被修正到新库（以旧库为切换时点的权威，新系统的增量单独计入）。
 *
 * 用法：node migration/export/reconcile-quota.mjs [--apply]
 */
import fs from 'node:fs';
import path from 'node:path';

const KEY = 'wbpk_gwulqLjj4p42vvyAlU0zBS_trGbctB22q1XHOu1O54SMyjL9w1PTrNa';
const OLD = 'https://hall-of-constellations.app.workbuddy.host/.cloud/database/rest';
const API = 'https://www.dimanchor.xyz/api/da-v2';
const envFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'vercel-env.txt');
const envMap = {};
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
  if (m && m[2]) envMap[m[1]] = m[2];
}
const OPS = envMap.OPS_TOKEN || '';
const APPLY = process.argv.includes('--apply');

async function oldRows(table) {
  const res = await fetch(`${OLD}/${table}?select=*&limit=100000`, { headers: { 'x-wb-webapp-access-key': KEY } });
  if (!res.ok) throw new Error('读旧库 ' + table + ' 失败 HTTP ' + res.status);
  const j = await res.json();
  return Array.isArray(j) ? j : (j.data || []);
}
async function boot(sql, params) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), 25000);
  try {
    const r = await fetch(API + '?r=ops.bootstrap&token=' + OPS, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-token': OPS },
      body: JSON.stringify({ sql: [sql], params: params || [] }), signal: c.signal
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error('ops 失败: ' + String(j.error || j).slice(0, 200));
    return (j.done[0].sample || []);
  } finally { clearTimeout(t); }
}

/* 旧库部分表对匿名读是关闭的（RLS），所以：余额用旧库实时读，
   发放/编码等以「切换前的本地导出快照」为基准（那份是全量、逐行核对过）。 */
const SNAP = process.env.LEGACY_EXPORT_DIR || '/Users/Admin/WorkBuddy/2026-11-07-15-18-14/migration/legacy-export';
const snap = (f) => JSON.parse(fs.readFileSync(path.join(SNAP, f + '.json'), 'utf8'));
let oldQuota = await oldRows('da_quota');
if (!oldQuota.length) oldQuota = snap('da_quota');
const oldCodes = snap('da_user_codes');
const oldGrants = snap('da_code_grants');
const oldClaims = snap('da_code_grant_claims');

const oldByOwner = new Map(oldQuota.map(r => [String(r.owner_id), r]));
const oldCodeByOwner = new Map(oldCodes.map(r => [String(r.owner_id), String(r.code)]));
const oldGrantById = new Map(oldGrants.map(r => [String(r.id), r]));
const oldClaimIds = new Set(oldClaims.map(r => String(r.grant_id)));

/* 引导通道只回样本前 5 行，这里用 string_agg 一次取全量 */
async function agg(sql) {
  const rows = await boot(`SELECT string_agg(t, chr(10)) AS j FROM (${sql}) s`);
  const j = rows[0] && rows[0].j;
  return j ? j.split('\n').map(line => { const p = line.split(','); return p; }) : [];
}
const newQuota = (await agg("SELECT owner_id::text || ',' || free_left::text || ',' || paid_left::text AS t FROM da_quota"))
  .map(p => ({ owner_id: p[0], free_left: Number(p[1]), paid_left: Number(p[2]) }));
const newGrants = (await agg("SELECT g.id::text || ',' || g.code || ',' || g.uses::text || ',' || (CASE WHEN g.id IN (SELECT grant_id FROM da_code_grant_claims) THEN '1' ELSE '0' END) AS t FROM da_code_grants g"))
  .map(p => ({ id: p[0], code: p[1], uses: Number(p[2]), claimed: p[3] === '1' }));
const newCodes = (await agg("SELECT owner_id::text || ',' || code AS t FROM da_user_codes"))
  .map(p => ({ owner_id: p[0], code: p[1] }));

const newByOwner = new Map(newQuota.map(r => [String(r.owner_id), r]));
const newOwnerByCode = new Map(newCodes.map(c => [String(c.code), String(c.owner_id)]));
const newCodeByOwner = new Map(newCodes.map(r => [String(r.owner_id), String(r.code)]));

/* 切换后只在新系统里发放并已领取的额度 */
const deltaByOwner = new Map();
for (const g of newGrants) {
  const id = String(g.id);
  if (oldGrantById.has(id)) continue;                  // 旧系统已有的，不算增量
  if (!g.claimed) continue;                           // 还没领取的，用户领取时自动入账
  const owner = newOwnerByCode.get(String(g.code));
  if (!owner) continue;
  deltaByOwner.set(owner, (deltaByOwner.get(owner) || 0) + Number(g.uses || 0));
}

/* 逐个 owner 对账 */
const fixes = [];
for (const [owner, oldRow] of oldByOwner) {
  const n = newByOwner.get(owner);
  if (!n) { fixes.push({ owner, code: oldCodeByOwner.get(owner), kind: 'missing_in_new', oldPaid: oldRow.paid_left }); continue; }
  const expectPaid = Number(oldRow.paid_left || 0) + (deltaByOwner.get(owner) || 0);
  const expectFree = Number(oldRow.free_left || 0);
  if (Number(n.paid_left) !== expectPaid || Number(n.free_left) !== expectFree) {
    fixes.push({
      owner, code: oldCodeByOwner.get(owner),
      kind: 'balance_diff',
      now: { free: n.free_left, paid: n.paid_left },
      expect: { free: expectFree, paid: expectPaid }
    });
  }
}
/* 新库里有、旧库没有的 owner（切换后新注册/新登录的），不动 */
const onlyNew = [...newByOwner.keys()].filter(o => !oldByOwner.has(o));

console.log('旧库余额行：' + oldQuota.length + '　新库余额行：' + newQuota.length);
console.log('切换后新发并已领取的增量 owner 数：' + deltaByOwner.size);
console.log('需修正条数：' + fixes.length + '　仅新库有的 owner：' + onlyNew.length);
for (const f of fixes.slice(0, 20)) console.log('  ', JSON.stringify(f));

if (APPLY && fixes.length) {
  for (const f of fixes) {
    if (f.kind !== 'balance_diff') continue;
    await boot('UPDATE da_quota SET free_left=$2, paid_left=$3, updated_at=now() WHERE owner_id=$1', [f.owner, f.expect.free, f.expect.paid]);
  }
  console.log('\n已修正 ' + fixes.filter(f => f.kind === 'balance_diff').length + ' 条余额');
}
