import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';

if (!process.env.DATABASE_URL) {
  console.error('请先设置 DATABASE_URL 再跑 e2e；示例见交付清单。');
  process.exit(2);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'e2e-jwt-secret';
process.env.OTP_SECRET = process.env.OTP_SECRET || 'e2e-otp-secret';
process.env.WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'e2e-webhook-secret';
process.env.SMS_PROVIDER = 'mock';
process.env.EMAIL_PROVIDER = 'mock';
process.env.ALLOW_MOCK_OTP = 'true';

const L = await import('../../api/da-lib.mjs');
const { default: daV2 } = await import('../../api/da-v2.js');

const phone = '+86 139' + String(crypto.randomInt(10000000, 99999999));
const base = 'https://test.local/api/da-v2?r=';
const call = async (route, body, token) => {
  const res = await daV2(new Request(base + route, {
    method: body === null ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === null ? undefined : JSON.stringify(body)
  }));
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

console.log('测试手机号:', phone);
const health = await call('health', null);
assert.equal(health.status, 200, '健康检查失败: ' + JSON.stringify(health.json));
console.log('✓ 健康检查');

const sent = await call('auth.send', { channel: 'phone', target: phone });
assert.equal(sent.status, 200, '发码失败: ' + JSON.stringify(sent.json));
const code = sent.json.dev_code;
assert.ok(code && /^\d{6}$/.test(code), 'mock 通道没有返回验证码');
console.log('✓ 发送验证码');

const verified = await call('auth.verify', { verificationId: sent.json.verification_id, token: code });
assert.equal(verified.status, 200, '登录失败: ' + JSON.stringify(verified.json));
const token = verified.json.access_token;
assert.ok(token, '没有拿到 access_token');
console.log('✓ 校验登录与 JWT');

const me = await call('auth.me', null, token);
assert.equal(me.status, 200);
assert.equal(me.json.user.phone, phone);
console.log('✓ 用户信息查询');

const codeRes = await call('data.rpc', { name: 'da_my_code', args: {} }, token);
assert.match(codeRes.json.data, /^[A-Z0-9]{6}$/);
console.log('✓ 用户编码：' + codeRes.json.data);

const q0 = await call('data.rpc', { name: 'da_q_get', args: {} }, token);
assert.equal(q0.json.data.ok, true);
console.log('✓ 资产查询：免费 ' + q0.json.data.free_left + ' / 付费 ' + q0.json.data.paid_left);

const eventId = 'e2e-' + crypto.randomBytes(8).toString('hex');
const payload = { event_id: eventId, phone, uses: 3, source: 'e2e' };
const raw = JSON.stringify(payload);
const sig = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(raw).digest('hex');
const hook = () => L.handleWebhook({
  headers: { get: (k) => k === 'x-webhook-signature' ? 'sha256=' + sig : '' },
  text: async () => raw
});
const h1 = await hook();
assert.equal(h1.status, 200, '回调失败: ' + JSON.stringify(await h1.json()));
const q1 = await call('data.rpc', { name: 'da_q_get', args: {} }, token);
assert.equal(q1.json.data.paid_left, q0.json.data.paid_left + 3, '回调没有到账');
console.log('✓ Webhook 到账 +3');

const h2 = await hook();
const h2json = await h2.json();
assert.equal(h2.status, 200);
assert.equal(h2json.duplicated, true, '重复回调没有幂等');
const q2 = await call('data.rpc', { name: 'da_q_get', args: {} }, token);
assert.equal(q2.json.data.paid_left, q1.json.data.paid_left, '重复回调重复到账');
console.log('✓ Webhook 幂等');

const u = await L.one('SELECT id FROM da_users WHERE phone=$1', [phone]);
await L.sql('DELETE FROM da_webhook_events WHERE event_id=$1', [eventId]);
await L.sql('DELETE FROM da_users WHERE id=$1', [u.id]);
console.log('✓ 测试数据清理');
console.log('\nE2E 全部通过');
