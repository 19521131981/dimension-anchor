#!/usr/bin/env node
/**
 * v2 新功能验收：上云备份表 / 用户隔离 / 绑定邮箱 / 资料保存 / 会话时长
 * 用法：node migration/tests/e2e-v2-features.mjs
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
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? '  → ' + detail : ''));
}
async function boot(sql, params) {
  const res = await fetch(API + '?r=ops.bootstrap&token=' + OPS, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-token': OPS },
    body: JSON.stringify({ sql: [sql], params: params || [] })
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error('ops 失败: ' + JSON.stringify(j).slice(0, 240));
  return (j.done[0].sample || []);
}
async function api(route, body, token) {
  const res = await fetch(API + '?r=' + route, {
    method: body === null ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === null ? undefined : JSON.stringify(body)
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
/* 造一个测试账号并登录 */
async function makeUser(tag) {
  const phone = '+86 199' + String(crypto.randomInt(10000000, 99999999));
  const cid = 'e2e-' + tag + '-' + crypto.randomBytes(6).toString('hex');
  await boot(
    `INSERT INTO da_users(id,phone,email,status) VALUES($1,$2,$3,'active') ON CONFLICT (id) DO NOTHING`,
    ['e2e-user-' + tag, phone, 'e2e-' + tag + '@test.local']);
  const sub = (await boot('SELECT id FROM da_users WHERE phone=$1', [phone]))[0].id;
  await boot('INSERT INTO da_user_codes(owner_id,code) VALUES($1,$2) ON CONFLICT DO NOTHING', [sub, 'E2E' + tag.toUpperCase().slice(0, 3)]);
  await boot('INSERT INTO da_quota(owner_id,free_left,paid_left) VALUES($1,1,0) ON CONFLICT DO NOTHING', [sub]);
  const code = '654321';
  await boot(
    `INSERT INTO da_otp(challenge_id,channel,target,code_hash,expires_at) VALUES($1,'phone',$2,$3, now()+interval '10 minutes')`,
    [cid, phone, otpHash(code, cid)]);
  const vr = await api('auth.verify', { verificationId: cid, token: code });
  return { sub, token: vr.json.access_token, refresh: vr.json.refresh_token, cid, phone };
}

try {
  const A = await makeUser('ua');
  check('测试账号登录拿到 JWT', !!A.token);

  /* 1) 上云写入与读取 */
  const tid = 'th_e2e_' + crypto.randomBytes(4).toString('hex');
  const ins = await api('data.table', {
    table: 'da_threads', op: 'insert', deviceId: 'dv_e2e',
    rows: [{ id: tid, title: '测试传讯', messages: [{ role: 'ta', text: '在的' }], at: Date.now(), updated_at: Date.now() }]
  }, A.token);
  check('写入传讯线程', ins.status === 200 && Array.isArray(ins.json.data) && ins.json.data.length === 1,
    'HTTP ' + ins.status + ' ' + JSON.stringify(ins.json).slice(0, 200));

  const rd = await api('data.table', { table: 'da_readings', op: 'insert', deviceId: 'dv_e2e', rows: [{ id: 'rd_e2e_' + tid, payload: { q: '测试' }, at: Date.now() }] }, A.token);
  check('写入解读记录', rd.status === 200 && (rd.json.data || []).length === 1);
  const pf = await api('data.table', { table: 'da_profiles', op: 'insert', deviceId: 'dv_e2e', rows: [{ id: 'pf_e2e_' + tid, payload: { name: '测试角色' } }] }, A.token);
  check('写入角色档案', pf.status === 200 && (pf.json.data || []).length === 1);
  const dev = await api('data.table', { table: 'da_user_devices', op: 'insert', deviceId: 'dv_e2e', rows: [{ device_id: 'dv_e2e' }] }, A.token);
  check('登记设备关系', dev.status === 200, 'HTTP ' + dev.status + ' ' + JSON.stringify(dev.json).slice(0, 200));

  /* 2) 重复写入应覆盖而不是新增 */
  const again = await api('data.table', {
    table: 'da_threads', op: 'insert', deviceId: 'dv_e2e',
    rows: [{ id: tid, title: '测试传讯（改）', messages: [{ role: 'ta', text: '还在' }], at: Date.now(), updated_at: Date.now() }]
  }, A.token);
  const cnt = (await boot('SELECT count(*)::int AS c FROM da_threads WHERE id=$1', [tid]))[0].c;
  check('重复上云是覆盖不是新增', cnt === 1, '行数=' + cnt);

  /* 3) 读回来内容正确 */
  const got = await api('data.table', { table: 'da_threads', op: 'select', deviceId: 'dv_e2e', filters: [{ col: 'id', op: 'eq', value: tid }] }, A.token);
  const row = (got.json.data || [])[0];
  check('云端读回线程内容', !!row && row.title === '测试传讯（改）', row ? row.title : '未读到');

  /* 4) 隔离：另一个账号读不到 */
  const B = await makeUser('ub');
  const peek = await api('data.table', { table: 'da_threads', op: 'select', deviceId: 'dv_e2e', filters: [{ col: 'id', op: 'eq', value: tid }] }, B.token);
  check('别的账号读不到我的线程', (peek.json.data || []).length === 0, '读到 ' + (peek.json.data || []).length + ' 条');

  /* 5) 绑定邮箱 */
  const mail = 'e2e-' + crypto.randomBytes(4).toString('hex') + '@test.local';
  const be = await api('account.bind-email', { email: mail }, A.token);
  check('绑定邮箱', be.status === 200 && be.json && be.json.email === mail, JSON.stringify(be.json).slice(0, 120));
  const dup = await api('account.bind-email', { email: mail }, B.token);
  check('邮箱不能被两个账号占用', dup.status === 409 || (dup.json && dup.json.error === 'EMAIL_TAKEN'), 'HTTP ' + dup.status);

  /* 6) 资料保存（昵称头像上云） */
  const up = await api('account.profile', { nickname: '小锚', avatar: 'star' }, A.token);
  check('昵称头像存到账号', up.status === 200 && up.json && up.json.nickname === '小锚', JSON.stringify(up.json).slice(0, 120));

  /* 7) 会话时长 */
  const rt = await api('auth.refresh', { refreshToken: A.refresh });
  check('刷新会话可用', rt.status === 200 && !!rt.json.access_token, 'HTTP ' + rt.status + ' ' + JSON.stringify(rt.json).slice(0, 120));
  const rt2 = await api('auth.refresh', { refreshToken: rt.json.refresh_token });
  check('刷新后能再次刷新（长会话）', rt2.status === 200 && !!rt2.json.access_token);

  /* 8) 清理 */
  await boot('DELETE FROM da_code_grant_claims WHERE owner_id=$1', [A.sub]);
  await boot('DELETE FROM da_threads WHERE user_id=$1', [A.sub]);
  await boot('DELETE FROM da_readings WHERE user_id=$1', [A.sub]);
  await boot('DELETE FROM da_profiles WHERE user_id=$1', [A.sub]);
  await boot('DELETE FROM da_user_devices WHERE user_id=$1', [A.sub]);
  await boot('DELETE FROM da_quota WHERE owner_id=$1', [A.sub]);
  await boot('DELETE FROM da_user_codes WHERE owner_id=$1', [A.sub]);
  await boot('DELETE FROM da_otp WHERE challenge_id=$1', [A.cid]);
  await boot('DELETE FROM da_users WHERE id=$1', [A.sub]);
  await boot('DELETE FROM da_quota WHERE owner_id=$1', [B.sub]);
  await boot('DELETE FROM da_user_codes WHERE owner_id=$1', [B.sub]);
  await boot('DELETE FROM da_otp WHERE challenge_id=$1', [B.cid]);
  await boot('DELETE FROM da_users WHERE id=$1', [B.sub]);
  check('测试数据清理', true);
} catch (e) {
  check('执行中断', false, e.message);
}

const pass = results.filter(r => r.ok).length;
console.log('\n通过 ' + pass + '/' + results.length);
process.exit(pass === results.length ? 0 : 1);
