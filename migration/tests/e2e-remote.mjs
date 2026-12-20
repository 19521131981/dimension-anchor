#!/usr/bin/env node
/**
 * 对已部署的新系统跑真实全链路 E2E：
 *   注入验证码 → 登录换 JWT → 查资产 → 支付回调入账 → 幂等校验 → 清理
 * 用法：node migration/tests/e2e-remote.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://www.dimanchor.xyz/api/da-v2';
const BOOT = API + '?r=ops.bootstrap';
const WEBHOOK = 'https://www.dimanchor.xyz/api/pay-webhook';
const envFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'vercel-env.txt');
const envMap = {};
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
  if (m && m[2]) envMap[m[1]] = m[2];
}
const TOKEN = envMap.OPS_TOKEN || '';
const JWT_SECRET = envMap.JWT_SECRET;
const WEBHOOK_SECRET = envMap.WEBHOOK_SECRET;
const otpHash = (code, cid) => crypto.createHmac('sha256', JWT_SECRET).update(cid + ':' + code).digest('hex');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? '  → ' + detail : ''));
}
async function boot(sql, params) {
  const res = await fetch(BOOT + '&token=' + TOKEN, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-token': TOKEN },
    body: JSON.stringify({ sql: [sql], params: params || [] })
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error('bootstrap 失败: ' + JSON.stringify(j).slice(0, 300));
  return (j.done[0].sample || [])[0];
}
async function api(route, body, token) {
  const res = await fetch(API + '?r=' + route, {
    method: body === null ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === null ? undefined : JSON.stringify(body)
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

const TEST_PHONE = '+86 13510353447';      // GWC2CM，手机号与新库一致
const TEST_CODE = '246810';
const CID = 'e2e-' + crypto.randomBytes(8).toString('hex');
let token = '';

try {
  /* 1. 注入验证码 */
  await boot(
    `INSERT INTO da_otp(challenge_id,channel,target,code_hash,expires_at) VALUES($1,'phone',$2,$3, now()+interval '10 minutes')`,
    [CID, TEST_PHONE, otpHash(TEST_CODE, CID)]
  );
  check('注入验证码挑战', true, CID);

  /* 2. 校验登录换 JWT */
  const vr = await api('auth.verify', { verificationId: CID, token: TEST_CODE });
  token = vr.json.access_token;
  check('验证码换 JWT', vr.status === 200 && !!token, 'HTTP ' + vr.status);

  /* 3. 用户信息 */
  const me = await api('auth.me', null, token);
  check('查询用户信息', me.status === 200 && me.json.user?.phone === TEST_PHONE,
    JSON.stringify(me.json.user || me.json));

  /* 4. 用户编码与资产 */
  const code = await api('data.rpc', { name: 'da_my_code', args: {} }, token);
  check('读取用户编码', code.json.data === 'GWC2CM', String(code.json.data));
  const q = await api('data.rpc', { name: 'da_q_get', args: {} }, token);
  check('读取余额', q.json.data?.ok === true, JSON.stringify(q.json.data));
  const grants = await api('data.rpc', { name: 'da_my_grants', args: {} }, token);
  check('读取待领取发放', Array.isArray(grants.json.data), (grants.json.data || []).length + ' 条');

  /* 5. 领取一次未领取额度（若有） */
  const g = (grants.json.data || [])[0];
  if (g) {
    const cl = await api('data.rpc', { name: 'da_claim_grant', args: { p_id: g.id } }, token);
    check('领取额度到账', Number(cl.json.data) === Number(g.uses), '到账 ' + cl.json.data + ' 次');
  } else {
    check('领取额度到账', true, '该用户无待领取额度，跳过');
  }

  /* 6. 支付回调：专用测试账号 */
  const TU = 'e2e-user-' + crypto.randomBytes(4).toString('hex');
  const TC = ('E2E' + crypto.randomBytes(3).toString('hex')).slice(0, 6).toUpperCase();
  const EV = 'e2e-event-' + crypto.randomBytes(4).toString('hex');
  await boot(`INSERT INTO da_users(id,status) VALUES($1,'system') ON CONFLICT DO NOTHING`, [TU]);
  await boot(`INSERT INTO da_user_codes(owner_id,code) VALUES($1,$2) ON CONFLICT DO NOTHING`, [TU, TC]);
  await boot(`INSERT INTO da_quota(owner_id,free_left,paid_left) VALUES($1,0,0) ON CONFLICT DO NOTHING`, [TU]);

  const payload = JSON.stringify({ event_id: EV, code: TC, uses: 7, source: 'e2e' });
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex');
  const wh = await fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-signature': 'sha256=' + sig },
    body: payload
  });
  const whj = await wh.json().catch(() => ({}));
  check('支付回调入账', wh.status === 200 && whj.ok && whj.duplicated === false, JSON.stringify(whj));

  const q2 = await boot('SELECT paid_left FROM da_quota WHERE owner_id=$1', [TU]);
  check('回调后余额 +7', Number(q2.paid_left) === 7, 'paid_left=' + q2.paid_left);

  /* 7. 幂等：同一 event_id 再来一次 */
  const wh2 = await fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-signature': 'sha256=' + sig },
    body: payload
  });
  const wh2j = await wh2.json().catch(() => ({}));
  const q3 = await boot('SELECT paid_left FROM da_quota WHERE owner_id=$1', [TU]);
  check('重复回调被幂等拦截', wh2j.duplicated === true && Number(q3.paid_left) === 7,
    'duplicated=' + wh2j.duplicated + ' paid_left=' + q3.paid_left);

  /* 8. 错误签名必须被拒 */
  const bad = await fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-signature': 'sha256=deadbeef' },
    body: payload
  });
  check('错误签名被拒', bad.status === 401, 'HTTP ' + bad.status);

  /* 清理 */
  await boot(`DELETE FROM da_webhook_events WHERE event_id=$1`, [EV]);
  await boot(`DELETE FROM da_code_grants WHERE code=$1`, [TC]);
  await boot(`DELETE FROM da_user_codes WHERE owner_id=$1`, [TU]);
  await boot(`DELETE FROM da_quota WHERE owner_id=$1`, [TU]);
  await boot(`DELETE FROM da_users WHERE id=$1`, [TU]);
  await boot(`DELETE FROM da_otp WHERE challenge_id=$1`, [CID]);
  check('测试数据清理', true, '');
} catch (e) {
  check('E2E 执行中断', false, e.message);
  try { await boot(`DELETE FROM da_otp WHERE challenge_id=$1`, [CID]); } catch {}
}

const pass = results.filter(r => r.ok).length;
console.log('\nE2E 通过 ' + pass + '/' + results.length);
process.exit(pass === results.length ? 0 : 1);
