#!/usr/bin/env node
/**
 * 迁移后逐用户核对：手机号 → 编码 → 免费/付费余额 → 未领取发放次数。
 * 用法：DATABASE_URL='...' node verify-migration.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

if (!process.env.DATABASE_URL) { console.error('缺少 DATABASE_URL'); process.exit(2); }
const DIR = process.env.LEGACY_EXPORT_DIR || '/Users/Admin/WorkBuddy/2026-11-07-15-18-14/migration/legacy-export';
const L = await import('../../api/da-lib.mjs');

function csv(name) {
  const p = path.join(DIR, name + '.csv');
  if (!fs.existsSync(p)) return [];
  const rows = [], text = fs.readFileSync(p, 'utf8');
  let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  const head = (rows.shift() || []).map(s => s.replace(/^\uFEFF/, '').trim());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}
const pick = (r, ...ks) => ks.map(k => r[k]).find(v => v !== undefined && v !== '') || '';
const users = csv('auth_users').length ? csv('auth_users') : csv('users');
const codes = csv('da_user_codes');
const quota = csv('da_quota');
const grants = csv('da_code_grants');
const claims = csv('da_code_grant_claims');

const quotaBy = new Map(quota.map(r => [pick(r, 'owner_id', 'user_id'), r]));
const codeBy = new Map(codes.map(r => [pick(r, 'owner_id', 'user_id'), pick(r, 'code')]));
const claimedIds = new Set(claims.map(r => String(pick(r, 'grant_id'))));
const unclaimedByCode = new Map();
for (const g of grants) {
  const c = L.normCode(pick(g, 'code'));
  if (!c || claimedIds.has(String(pick(g, 'id')))) continue;
  unclaimedByCode.set(c, (unclaimedByCode.get(c) || 0) + Number(pick(g, 'uses')) || 0);
}

let ok = 0;
const fails = [];
for (const u of users) {
  const id = pick(u, 'sub', 'id', 'owner_id');
  const phone = L.normPhone(pick(u, 'phone_number', 'phone'));
  if (!id || !phone) continue;
  const oldCode = L.normCode(codeBy.get(id));
  const oldQ = quotaBy.get(id) || {};
  const oldFree = Number(pick(oldQ, 'free_left', 'free')) || 0;
  const oldPaid = Number(pick(oldQ, 'paid_left', 'paid')) || 0;
  const oldUnclaimed = unclaimedByCode.get(oldCode) || 0;

  const nU = await L.one('SELECT id FROM da_users WHERE phone=$1', [phone]);
  const nC = nU ? await L.one('SELECT code FROM da_user_codes WHERE owner_id=$1', [nU.id]) : null;
  const nQ = nU ? await L.one('SELECT free_left,paid_left FROM da_quota WHERE owner_id=$1', [nU.id]) : null;
  const nUnclaimed = nU ? Number((await L.one(`SELECT coalesce(sum(g.uses),0)::int AS n
    FROM da_code_grants g JOIN da_user_codes c ON c.code=g.code AND c.owner_id=$1
    WHERE NOT EXISTS (SELECT 1 FROM da_code_grant_claims cl WHERE cl.grant_id=g.id AND cl.owner_id=$1)`, [nU.id]))?.n || 0) : 0;

  const problems = [];
  if (!nU) problems.push('新库没有这个手机号');
  if (nC?.code !== oldCode) problems.push('编码不一致: ' + oldCode + ' → ' + nC?.code);
  if (Number(nQ?.free_left) !== oldFree) problems.push('免费次数不一致: ' + oldFree + ' → ' + nQ?.free_left);
  /* 新库会把待领取发放单独保留，所以只核对「已入账 + 未领取」总和 */
  const newTotal = Number(nQ?.paid_left || 0) + nUnclaimed;
  if (newTotal !== oldPaid + oldUnclaimed) problems.push('付费总额不一致: ' + (oldPaid + oldUnclaimed) + ' → ' + newTotal);
  if (problems.length) fails.push({ phone: phone.replace(/\d(?=\d{4})/g, '*'), code: oldCode, problems });
  else ok++;
}
console.log(JSON.stringify({ checked: ok + fails.length, ok, failed: fails.length, fails: fails.slice(0, 50) }, null, 2));
process.exit(fails.length ? 1 : 0);
