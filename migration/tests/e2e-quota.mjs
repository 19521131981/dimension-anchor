#!/usr/bin/env node
/**
 * 额度 RPC 验收：da_q_get / da_q_take / da_q_set / da_q_give 的语义必须与原库一致。
 * 用法：node migration/tests/e2e-quota.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://www.dimanchor.xyz/api/da-v2';
const envFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'vercel-env.txt');
const envMap = {};
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
  if (m && m[2]) envMap[m[1]] = m[2];
}
const OPS = envMap.OPS_TOKEN || '';
const otpHash = (code, cid) => crypto.createHmac('sha256', envMap.JWT_SECRET).update(cid + ':' + code).digest('hex');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log((ok ? '✓ ' : '✗ ') + name + (detail !== undefined ? '  → ' + JSON.stringify(detail) : ''));
}
async function boot(sql, params) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), 25000);
  try {
    const r = await fetch(API + '?r=ops.bootstrap&token=' + OPS, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-token': OPS },
      body: JSON.stringify({ sql: [sql], params: params || [] }), signal: c.signal
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(String(j.error || j).slice(0, 200));
    return (j.done[0].sample || []);
  } finally { clearTimeout(t); }
}
async function rpc(name, args, token) {
  const r = await fetch(API + '?r=data.rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ name, args: args || {} })
  });
  const j = await r.json().catch(() => ({}));
  return j.data;
}

const TAG = 'q' + crypto.randomBytes(3).toString('hex');
const SUB = 'e2e-quota-' + TAG;
const PHONE = '+86 199' + String(crypto.randomInt(10000000, 99999999));

try {
  await boot(`INSERT INTO da_users(id,phone,email,status) VALUES($1,$2,$3,'active') ON CONFLICT DO NOTHING`, [SUB, PHONE, TAG + '@test.local']);
  await boot('INSERT INTO da_quota(owner_id,free_left,paid_left) VALUES($1,$2,$3) ON CONFLICT (owner_id) DO UPDATE SET free_left=$2, paid_left=$3', [SUB, 2, 5]);

  /* 造一个登录会话 */
  const cid = 'e2e-' + TAG;
  await boot(`INSERT INTO da_otp(challenge_id,channel,target,code_hash,expires_at) VALUES($1,'phone',$2,$3, now()+interval '10 minutes')`, [cid, PHONE, otpHash('135790', cid)]);
  const vr = await fetch(API + '?r=auth.verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ verificationId: cid, token: '135790' }) });
  const token = (await vr.json()).access_token;
  check('拿到会话', !!token);

  const g0 = await rpc('da_q_get', {}, token);
  check('da_q_get 返回余额', g0 && g0.ok === true && g0.free_left === 2 && g0.paid_left === 5, g0);
  check('da_q_get 带 fresh 标记（首次同步用）', g0 && g0.fresh === true, g0 && g0.fresh);

  const t1 = await rpc('da_q_take', { p_n: 1 }, token);
  check('消耗 1 次：先扣免费', t1 && t1.ok === true && t1.free_left === 1 && t1.paid_left === 5 && t1.free_taken === 1, t1);

  const t2 = await rpc('da_q_take', { p_n: 3 }, token);
  check('再消耗 3 次：免费用尽后扣付费', t2 && t2.ok === true && t2.free_left === 0 && t2.paid_left === 3 && t2.free_taken === 1 && t2.paid_taken === 2, t2);

  const t3 = await rpc('da_q_take', { p_n: 99 }, token);
  check('超额消耗被拒并回传余额', t3 && t3.ok === false && t3.reason === 'NO_QUOTA' && t3.free_left === 0 && t3.paid_left === 3, t3);

  const gv = await rpc('da_q_give', { p_free: 999, p_paid: 999 }, token);
  check('自己给自己加次数已被关闭', gv && gv.ok === false && gv.reason === 'DISABLED', gv);

  const st = await rpc('da_q_set', { p_free: 999, p_paid: 999 }, token);
  check('有余额的账号不能被覆盖', st && st.ok === false && st.reason === 'ALREADY_SET', st);

  /* 真正的空白新号：允许把本机起算值补种一次 */
  const SUB2 = SUB + '-new';
  await boot(`INSERT INTO da_users(id,phone,email,status) VALUES($1,$2,$3,'active') ON CONFLICT DO NOTHING`, [SUB2, '+86 198' + String(crypto.randomInt(10000000, 99999999)), TAG + 'n@test.local']);
  await boot('INSERT INTO da_quota(owner_id) VALUES($1) ON CONFLICT DO NOTHING', [SUB2]);
  const cid2 = 'e2e-' + TAG + 'n';
  const phone2 = (await boot('SELECT phone FROM da_users WHERE id=$1', [SUB2]))[0].phone;
  await boot(`INSERT INTO da_otp(challenge_id,channel,target,code_hash,expires_at) VALUES($1,'phone',$2,$3, now()+interval '10 minutes')`, [cid2, phone2, otpHash('246813', cid2)]);
  const vr2 = await fetch(API + '?r=auth.verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ verificationId: cid2, token: '246813' }) });
  const token2 = (await vr2.json()).access_token;
  const st2 = await rpc('da_q_set', { p_free: 2, p_paid: 0 }, token2);
  check('空白新号可补种起算值', st2 && st2.ok === true && st2.free_left === 2, st2);
  const st3 = await rpc('da_q_set', { p_free: 999, p_paid: 0 }, token2);
  check('补种后不能再改', st3 && st3.ok === false && st3.reason === 'ALREADY_SET', st3);
  await boot('DELETE FROM da_quota WHERE owner_id=$1', [SUB2]);
  await boot('DELETE FROM da_otp WHERE challenge_id=$1', [cid2]);
  await boot('DELETE FROM da_users WHERE id=$1', [SUB2]);

  const g1 = await rpc('da_q_get', {}, token);
  check('最终余额正确（2→0 免费，5→3 付费）', g1 && g1.free_left === 0 && g1.paid_left === 3, g1);

  await boot('DELETE FROM da_code_grant_claims WHERE owner_id=$1', [SUB]);
  await boot('DELETE FROM da_quota WHERE owner_id=$1', [SUB]);
  await boot('DELETE FROM da_user_codes WHERE owner_id=$1', [SUB]);
  await boot('DELETE FROM da_otp WHERE challenge_id=$1', [cid]);
  await boot('DELETE FROM da_users WHERE id=$1', [SUB]);
  check('测试数据清理', true);
} catch (e) {
  check('执行中断', false, e.message);
}
const pass = results.filter(r => r.ok).length;
console.log('\n通过 ' + pass + '/' + results.length);
process.exit(pass === results.length ? 0 : 1);
