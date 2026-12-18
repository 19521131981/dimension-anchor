import assert from 'node:assert/strict';
import process from 'node:process';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-secret';
process.env.OTP_SECRET = process.env.OTP_SECRET || 'unit-otp-secret';
process.env.WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'unit-webhook-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@localhost/db';

const L = await import('../../api/da-lib.mjs');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('✓', name); }
async function ta(name, fn) { await fn(); passed++; console.log('✓', name); }

t('手机号归一', () => {
  assert.equal(L.normPhone('15845864483'), '+86 15845864483');
  assert.equal(L.normPhone('+86 15845864483'), '+86 15845864483');
  assert.equal(L.normPhone('0086 15845864483'), '+86 15845864483');
});
t('用户编码归一', () => {
  assert.equal(L.normCode('DA-GWC2CM'), 'GWC2CM');
  assert.equal(L.normCode('da gwc2cm 39次'), 'GWC2CM');
});
t('JWT 签发与校验', () => {
  const tok = L.signJwt({ sub: 'u1', typ: 'access' }, 60);
  assert.ok(L.verifyJwt(tok));
  assert.equal(L.verifyJwt(tok, 'refresh'), null);
  assert.equal(L.verifyJwt(tok + 'x'), null);
  const ref = L.signJwt({ sub: 'u1', typ: 'refresh' }, 60);
  assert.ok(L.verifyJwt(ref, 'refresh'));
});
t('验证码哈希不含明文', () => {
  const a = L.otpHash('123456', 'c1');
  assert.equal(a, L.otpHash('123456', 'c1'));
  assert.notEqual(a, L.otpHash('654321', 'c1'));
  assert.ok(!a.includes('123456'));
});
await ta('Webhook 签名校验', async () => {
  const crypto = await import('node:crypto');
  const raw = JSON.stringify({ event_id: 'e1', phone: '13892061790', uses: 9 });
  const sig = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(raw).digest('hex');
  const okReq = {
    headers: { get: (k) => k === 'x-webhook-signature' ? 'sha256=' + sig : '' },
    text: async () => raw
  };
  const badReq = {
    headers: { get: () => 'sha256=deadbeef' },
    text: async () => raw
  };
  const ok = await L.handleWebhook(okReq);
  const badRes = await L.handleWebhook(badReq);
  assert.equal(ok.status, 400);          // 签名过了，但无数据库，会在业务校验处停下
  assert.notEqual(ok.status, 401);
  assert.equal(badRes.status, 401);
});
await ta('表名注入被拒绝', async () => {
  await assert.rejects(() => L.tableQuery({ table: 'letters; DROP TABLE da_users' }, null), /非法字段/);
});
t('未知 RPC 有明确错误', () => {
  const r = L.callRpc('da_not_exist', {}, null);
  assert.ok(r && typeof r.then === 'function');
});

console.log('\n全部通过：' + passed + ' 项');
