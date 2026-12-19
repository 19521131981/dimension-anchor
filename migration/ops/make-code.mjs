#!/usr/bin/env node
/**
 * 人工一次性登录码：核验身份后，为指定手机号/邮箱生成一个可用的登录码。
 * 不依赖任何短信服务商，适合「短信资质拿不到」时的兜底。
 *
 * 用法：
 *   node migration/ops/make-code.mjs --phone 13892061790            # 生成 6 位码并打印
 *   node migration/ops/make-code.mjs --email a@b.com --code 123456
 *   node migration/ops/make-code.mjs --phone 13892061790 --code 123456 --ttl 30
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://www.dimanchor.xyz/api/da-v2?r=ops.bootstrap';
const envFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'vercel-env.txt');
const envMap = {};
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
  if (m && m[2]) envMap[m[1]] = m[2];
}
const TOKEN = envMap.OPS_TOKEN || '';

async function sql(text, params) {
  const res = await fetch(API + '&token=' + TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ops-token': TOKEN },
    body: JSON.stringify({ sql: [text], params: params || [] })
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error('写入失败: ' + JSON.stringify(j).slice(0, 300));
  return (j.done[0].sample || []);
}
function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('0086')) d = d.slice(4);
  if (d.length === 13 && d.startsWith('86')) return '+86 ' + d.slice(2);
  if (d.length === 11 && d.startsWith('1')) return '+86 ' + d;
  return '+' + d;
}

const argv = process.argv.slice(2);
function opt(name, def) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
}
const rawPhone = opt('phone', '');
const rawEmail = opt('email', '');
const ttl = Number(opt('ttl', '30')) || 30;
let code = opt('code', '');
if (!code) code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
if (!rawPhone && !rawEmail) { console.error('需要 --phone 或 --email'); process.exit(2); }

const channel = rawPhone ? 'phone' : 'email';
const target = rawPhone ? normPhone(rawPhone) : String(rawEmail).trim().toLowerCase();
const cid = 'manual-' + crypto.randomBytes(8).toString('hex');
const hash = crypto.createHmac('sha256', envMap.JWT_SECRET).update(cid + ':' + code).digest('hex');

await sql(
  `INSERT INTO da_otp(challenge_id,channel,target,code_hash,expires_at) VALUES($1,$2,$3,$4, now() + ($5 || ' minutes')::interval)`,
  [cid, channel, target, hash, String(ttl)]
);

console.log('已生成一次性登录码');
console.log('  目标：' + target);
console.log('  验证码：' + code);
console.log('  有效期：' + ttl + ' 分钟');
console.log('  挑战 ID：' + cid);
console.log('\n把验证码告诉用户即可（前端「验证码登录」处输入即可登录）。');
