#!/usr/bin/env node
/**
 * 值级 md5 签名双向校验（文件端）。
 * 与库端 SQL `md5(string_agg(x, '|' ORDER BY x))` 使用同一算法：
 *   1) 把每一行的若干字段用 '|' 拼成一个「行串」
 *   2) 把所有行串再用 '|' 拼成一个长串（注意：库里 string_agg 的分隔符也是 '|'）
 *   3) 对长串取 md5
 * 库端对应写法例：
 *   SELECT md5(string_agg(t.k, '|' ORDER BY t.k)) FROM (
 *     SELECT id::text||'|'||coalesce(phone_number,'')||'|'||coalesce(email,'') AS k FROM auth.users
 *   ) t
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = process.env.LEGACY_EXPORT_DIR ||
  path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'legacy-export');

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
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex');

/** 对一组行串排序后按 '|' 连接再取 md5（等价于 string_agg(x,'|' ORDER BY x)） */
function sig(keys) {
  const all = keys.slice().sort();
  return md5(all.join('|'));
}

const users = csv('auth_users');
const codes = csv('da_user_codes');
const quota = csv('da_quota');

// 排除项：与库端 SQL 保持完全一致的排除集合（漂移行 / 口径待裁定的行）
const EXCLUDE = (process.env.EXCLUDE_OWNERS || '').split(',').map(s => s.trim()).filter(Boolean);
const notExcluded = (id) => !EXCLUDE.includes(String(id));

// —— 用户：id 集合 & (id|phone|email) 值级 ——
const uRows = users.filter(r => notExcluded(pick(r, 'id', 'sub')));
const uIds = uRows.map(r => pick(r, 'id', 'sub'));
const uVals = uRows.map(r => {
  const id = pick(r, 'id', 'sub');
  return id + '|' + pick(r, 'phone_number', 'phone') + '|' + pick(r, 'email');
});

// —— 编码：(owner|code) ——
const cRows = codes.filter(r => !EXCLUDE.includes('CODE:' + pick(r, 'code')) &&
  notExcluded(pick(r, 'owner_id', 'user_id')));
const cVals = cRows.map(r => pick(r, 'owner_id', 'user_id') + '|' + pick(r, 'code'));

// —— 余额：(owner|free|paid) ——
const qRows = quota.filter(r => notExcluded(pick(r, 'owner_id', 'user_id')));
const qVals = qRows.map(r => pick(r, 'owner_id', 'user_id') + '|' +
  (Number(pick(r, 'free_left', 'free')) || 0) + '|' + (Number(pick(r, 'paid_left', 'paid')) || 0));

const out = {
  source_dir: DIR,
  exclude: EXCLUDE,
  users: { n: uRows.length, ids: sig(uIds), id_phone_email: sig(uVals) },
  codes: { n: cRows.length, owner_code: sig(cVals) },
  quota: { n: qRows.length, owner_free_paid: sig(qVals) }
};
console.log(JSON.stringify(out, null, 2));
