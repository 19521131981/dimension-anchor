#!/usr/bin/env node
/**
 * 值级 md5 签名 —— 新库侧（Neon，经只读 ops.bootstrap 通道）。
 * 与 sign-file.mjs 用同一算法、同一排除集，结果可直接对比。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const API = 'https://www.dimanchor.xyz/api/da-v2?r=ops.bootstrap';
const envFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'vercel-env.txt');
const OPS = (fs.readFileSync(envFile, 'utf8').match(/^OPS_TOKEN=(.+)$/m) || [])[1] || '';
const EXCLUDE = (process.env.EXCLUDE_OWNERS || '').split(',').map(s => s.trim()).filter(Boolean);
const EXCLUDE_CODES = (process.env.EXCLUDE_CODES || '').split(',').map(s => s.trim()).filter(Boolean);
const notExcluded = (id) => !EXCLUDE.includes(String(id));

async function q(sql) {
  const res = await fetch(API + '&token=' + OPS, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ops-token': OPS },
    body: JSON.stringify({ sql: [sql] })
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error('查询失败: ' + JSON.stringify(j).slice(0, 300));
  const sample = (j.done && j.done[0] && j.done[0].sample) || [];
  const raw = sample[0] && Object.values(sample[0])[0];
  return typeof raw === 'string' ? JSON.parse(raw) : (raw || []);
}
const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex');
const sig = arr => md5(arr.slice().sort().join('|'));

const users = await q('SELECT coalesce(json_agg(t)::text,\'[]\') AS j FROM (SELECT id::text AS id, phone AS phone_number, email FROM da_users) t');
const codes = await q('SELECT coalesce(json_agg(t)::text,\'[]\') AS j FROM (SELECT owner_id::text AS owner_id, code FROM da_user_codes) t');
const quota = await q('SELECT coalesce(json_agg(t)::text,\'[]\') AS j FROM (SELECT owner_id::text AS owner_id, free_left, paid_left FROM da_quota) t');

const uRows = users.filter(r => notExcluded(r.id));
const cRows = codes.filter(r => notExcluded(r.owner_id) && !EXCLUDE_CODES.includes(String(r.code)));
const qRows = quota.filter(r => notExcluded(r.owner_id));

const out = {
  exclude_owners: EXCLUDE,
  exclude_codes: EXCLUDE_CODES,
  users: {
    n: uRows.length,
    ids: sig(uRows.map(r => String(r.id))),
    id_phone_email: sig(uRows.map(r => String(r.id) + '|' + (r.phone_number || '') + '|' + (r.email || '')))
  },
  codes: { n: cRows.length, owner_code: sig(cRows.map(r => String(r.owner_id) + '|' + r.code)) },
  quota: {
    n: qRows.length,
    owner_free_paid: sig(qRows.map(r => String(r.owner_id) + '|' + Number(r.free_left) + '|' + Number(r.paid_left)))
  }
};
console.log(JSON.stringify(out, null, 2));
