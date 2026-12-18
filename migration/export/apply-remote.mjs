#!/usr/bin/env node
/**
 * 通过一次性引导通道把 schema + 密钥 + 导入 SQL 落到新库（Neon）。
 * 用法：node migration/export/apply-remote.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const API = 'https://www.dimanchor.xyz/api/da-v2?r=ops.bootstrap';
const envFile = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'vercel-env.txt');
const OPS = (fs.readFileSync(envFile, 'utf8').match(/^OPS_TOKEN=(.+)$/m) || [])[1] || '';
const TOKEN = OPS;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function splitStatements(text) {
  const out = [];
  let buf = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\s*--.*$/, '');
    buf += line + '\n';
    if (/;\s*$/.test(line)) {
      const s = buf.trim();
      if (s && s !== ';') out.push(s);
      buf = '';
    }
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

async function run(stmts, label) {
  let ok = 0;
  for (let i = 0; i < stmts.length; i += 20) {
    const chunk = stmts.slice(i, i + 20);
    const res = await fetch(API + '&token=' + TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ops-token': TOKEN },
      body: JSON.stringify({ sql: chunk })
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) {
      console.error('\n✗ ' + label + ' 失败于第 ' + i + ' 条：', JSON.stringify(j).slice(0, 300));
      const n = (j.done || []).length;
      console.error('  失败语句 #'+n+'：' + String(chunk[n] || chunk[0]).slice(0, 220).replace(/\s+/g, ' '));
      process.exit(1);
    }
    ok += chunk.length;
    process.stdout.write('\r  ' + label + '：' + ok + '/' + stmts.length);
  }
  console.log('\n✓ ' + label + ' 完成');
}

/* 1. 建表 */
const schema = fs.readFileSync(path.join(ROOT, 'new-backend/schema.sql'), 'utf8');
await run(splitStatements(schema), '建表');

/* 2. 密钥落库（避免必须去 Vercel 控制台手填） */
const secrets = fs.existsSync(path.join(ROOT, 'vercel-env.txt'))
  ? fs.readFileSync(path.join(ROOT, 'vercel-env.txt'), 'utf8') : '';
const envMap = {};
for (const line of secrets.split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
  if (m && m[2] && !m[2].startsWith('YOUR_')) envMap[m[1]] = m[2];
}
const secStmts = Object.keys(envMap)
  .filter(k => ['JWT_SECRET', 'WEBHOOK_SECRET', 'OPS_TOKEN', 'CRON_SECRET', 'LEGACY_PUBLISHABLE_KEY', 'LEGACY_ENDPOINT'].includes(k))
  .map(k => {
    const v = String(envMap[k]).replace(/'/g, "''");
    return `INSERT INTO da_config(key,value) VALUES('secret:${k}','${v}') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`;
  });
if (secStmts.length) await run(secStmts, '密钥落库');

/* 3. 导入 */
const importSql = path.join(ROOT, 'new-backend/import.sql');
if (fs.existsSync(importSql)) {
  const stmts = splitStatements(fs.readFileSync(importSql, 'utf8'));
  await run(stmts, '导入数据');
} else {
  console.log('（未找到 import.sql，跳过导入）');
}

/* 4. 校验计数 */
const checks = [
  'SELECT (SELECT count(*) FROM da_users)::int AS users',
  'SELECT (SELECT count(*) FROM da_user_codes)::int AS codes',
  'SELECT (SELECT count(*) FROM da_quota)::int AS quota',
  'SELECT (SELECT count(*) FROM da_code_grants)::int AS grants',
  'SELECT (SELECT count(*) FROM da_code_grant_claims)::int AS claims',
  'SELECT (SELECT count(*) FROM da_config WHERE key LIKE \'user_message:%\')::int AS messages',
  'SELECT (SELECT count(*) FROM letters)::int AS letters'
];
const res = await fetch(API + '&token=' + TOKEN, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-token': TOKEN },
  body: JSON.stringify({ sql: checks })
});
const j = await res.json().catch(() => ({}));
console.log('\n新库计数：');
for (const d of (j.done || [])) console.log('  ', JSON.stringify(d.sample && d.sample[0]));
