#!/usr/bin/env node
/**
 * 逐用户核对：把新库里的表整表拉回来，与本地导出的 CSV 逐行比对。
 * 用法：node migration/export/verify-remote.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://www.dimanchor.xyz/api/da-v2?r=ops.bootstrap';
const envFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'vercel-env.txt');
const OPS = (fs.readFileSync(envFile, 'utf8').match(/^OPS_TOKEN=(.+)$/m) || [])[1] || '';
const TOKEN = OPS;
const EXPORT = process.env.LEGACY_EXPORT_DIR ||
  '/Users/Admin/WorkBuddy/2026-11-07-15-18-14/migration/legacy-export';

async function fetchTable(table) {
  const res = await fetch(API + '&token=' + TOKEN, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-token': TOKEN },
    body: JSON.stringify({ sql: [`SELECT coalesce(json_agg(t)::text,'[]') AS j FROM ${table} t`] })
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error('读取 ' + table + ' 失败: ' + JSON.stringify(j).slice(0, 200));
  const sample = (j.done && j.done[0] && j.done[0].sample) || [];
  const raw = sample[0] && sample[0].j;
  return typeof raw === 'string' ? JSON.parse(raw) : (raw || []);
}
const local = (name) => JSON.parse(fs.readFileSync(path.join(EXPORT, name + '.json'), 'utf8'));
const key = (o, ...ks) => ks.map(k => String(o[k] === undefined ? '' : o[k])).join('|');
const index = (rows, fn) => { const m = new Map(); for (const r of rows) m.set(fn(r), r); return m; };

const problems = [];
const report = {};

// 1) 用户
const srcUsers = local('auth_users');
const dbUsers = await fetchTable('da_users');
report.users = { source: srcUsers.length, db: dbUsers.length };
const dbById = index(dbUsers, r => String(r.id));
const dbByPhone = index(dbUsers.filter(r => r.phone), r => String(r.phone));
for (const u of srcUsers) {
  const id = String(u.sub || u.id || '');
  const d = dbById.get(id);
  if (!d) { problems.push('用户 ' + id + ' 在新库缺失'); continue; }
  const sp = u.phone_number ? ('+86 ' + String(u.phone_number).replace(/\D/g, '').replace(/^86/, '')) : '';
  if (sp && d.phone && String(d.phone) !== sp) problems.push('手机号不一致 ' + id + ': ' + d.phone + ' ≠ ' + sp);
  if (sp && !dbByPhone.has(sp)) problems.push('手机号索引缺失 ' + sp);
  if (u.email && d.email && String(d.email) !== String(u.email).toLowerCase()) problems.push('邮箱不一致 ' + id);
}
for (const d of dbUsers) {
  if (!srcUsers.some(u => String(u.sub || u.id || '') === String(d.id)))
    problems.push('新库多出用户 ' + d.id + ' (' + d.phone + ')');
}

// 2) 编码
const srcCodes = local('da_user_codes');
const dbCodes = await fetchTable('da_user_codes');
report.codes = { source: srcCodes.length, db: dbCodes.length };
const dbCodeMap = index(dbCodes, r => String(r.owner_id));
for (const c of srcCodes) {
  const d = dbCodeMap.get(String(c.owner_id));
  if (!d) { problems.push('编码缺失 owner=' + c.owner_id); continue; }
  if (String(d.code) !== String(c.code)) problems.push('编码值变化 ' + c.code + ' → ' + d.code);
}
const srcCodeSet = new Set(srcCodes.map(c => String(c.code)));
for (const d of dbCodes) if (!srcCodeSet.has(String(d.code))) problems.push('新库多出编码 ' + d.code);

// 3) 余额
const srcQuota = local('da_quota');
const dbQuota = await fetchTable('da_quota');
report.quota = { source: srcQuota.length, db: dbQuota.length };
const dbQuotaMap = index(dbQuota, r => String(r.owner_id));
let freeSum = 0, paidSum = 0, srcFree = 0, srcPaid = 0;
for (const q of srcQuota) {
  const d = dbQuotaMap.get(String(q.owner_id));
  if (!d) { problems.push('余额行缺失 owner=' + q.owner_id); continue; }
  if (Number(d.free_left) !== Number(q.free_left)) problems.push('免费次数不一致 ' + q.owner_id + ': ' + d.free_left + ' ≠ ' + q.free_left);
  if (Number(d.paid_left) !== Number(q.paid_left)) problems.push('付费次数不一致 ' + q.owner_id + ': ' + d.paid_left + ' ≠ ' + q.paid_left);
  srcFree += Number(q.free_left || 0); srcPaid += Number(q.paid_left || 0);
}
for (const d of dbQuota) { freeSum += Number(d.free_left || 0); paidSum += Number(d.paid_left || 0); }
report.quota.free_sum = { source: srcFree, db: freeSum };
report.quota.paid_sum = { source: srcPaid, db: paidSum };
if (srcFree !== freeSum) problems.push('免费总额不一致');
if (srcPaid !== paidSum) problems.push('付费总额不一致');

// 4) 发放与领取
const srcGrants = local('da_code_grants');
const dbGrants = await fetchTable('da_code_grants');
const srcClaims = local('da_code_grant_claims');
const dbClaims = await fetchTable('da_code_grant_claims');
report.grants = { source: srcGrants.length, db: dbGrants.length };
report.claims = { source: srcClaims.length, db: dbClaims.length };
const dbGrantMap = index(dbGrants, r => String(r.id));
for (const g of srcGrants) {
  const d = dbGrantMap.get(String(g.id));
  if (!d) { problems.push('发放记录缺失 id=' + g.id); continue; }
  if (String(d.code) !== String(g.code)) problems.push('发放编码不一致 ' + g.id);
  if (Number(d.uses) !== Number(g.uses)) problems.push('发放次数不一致 ' + g.id + ': ' + d.uses + ' ≠ ' + g.uses);
}
const claimKey = c => String(c.grant_id) + '|' + String(c.owner_id);
const dbClaimSet = new Set(dbClaims.map(claimKey));
for (const c of srcClaims) if (!dbClaimSet.has(claimKey(c))) problems.push('领取记录缺失 ' + claimKey(c));

// 5) 配置与留言
const srcConfig = local('da_config');
const dbConfig = await fetchTable('da_config');
const dbCfgMap = index(dbConfig, r => String(r.key));
report.config = { source: srcConfig.length, db: dbConfig.length };
for (const c of srcConfig) {
  if (!String(c.key).startsWith('user_message:')) continue;
  const d = dbCfgMap.get(String(c.key));
  if (!d) { problems.push('留言缺失 ' + c.key); continue; }
  const a = JSON.parse(c.value || '{}'), b = JSON.parse(d.value || '{}');
  if (a.title !== b.title || a.body !== b.body) problems.push('留言内容不一致 ' + c.key);
}

// 6) 信件
const srcLetters = local('letters');
const dbLetters = await fetchTable('letters');
report.letters = { source: srcLetters.length, db: dbLetters.length };
const dbLetterIds = new Set(dbLetters.map(l => String(l.id)));
for (const l of srcLetters) if (!dbLetterIds.has(String(l.id))) problems.push('信件缺失 ' + l.id);

report.problems = problems.length;
report.verdict = problems.length === 0 ? 'PASS' : 'FAIL';
console.log(JSON.stringify(report, null, 2));
if (problems.length) { console.log('\n问题明细（前 30 条）：'); problems.slice(0, 30).forEach(p => console.log(' -', p)); }
fs.writeFileSync(path.join(EXPORT, '_verify_remote.json'), JSON.stringify({ report, problems }, null, 2));
