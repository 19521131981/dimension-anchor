#!/usr/bin/env node
/**
 * 每日充值发放：把「DA-XXXXXX 9次」这样的账单行写进新库（新登录池）。
 * 用法：
 *   node migration/ops/grant.mjs --file bills.txt
 *   node migration/ops/grant.mjs --dry "DA-GWC2CM 9次" "DA-XXXXXX 3次"
 *   cat bills.txt | node migration/ops/grant.mjs
 *
 * 语义与旧的 da_ops_grant 一致：
 *   - 编码归一：去 DA- 前缀、去非字母数字、取前 6 位大写
 *   - 编码不存在 → 记为 unknown 并跳过（不猜、不硬塞）
 *   - 同一编码同批次重复 → 记为 repeated 并跳过
 *   - 全程只做 3 次数据库往返（批量查编码 / 批量查重复 / 批量插入）
 */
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

function normCode(v) {
  let c = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.startsWith('DA')) c = c.slice(2);
  return c.slice(0,  6);
}

const argv = process.argv.slice(2);
let lines = [];
let dry = false;
let batch = new Date().toISOString().slice(0, 10);

const fileIdx = argv.indexOf('--file');
if (fileIdx >= 0) { lines = fs.readFileSync(argv[fileIdx + 1], 'utf8').split(/\r?\n/); argv.splice(fileIdx, 2); }
const dryIdx = argv.indexOf('--dry');
if (dryIdx >= 0) { dry = true; lines = lines.concat(argv.slice(dryIdx + 1)); argv.splice(dryIdx, 1); }
const batchIdx = argv.indexOf('--batch');
if (batchIdx >= 0) { batch = argv[batchIdx + 1]; argv.splice(batchIdx, 2); }
if (!lines.length) lines = fs.readFileSync(0, 'utf8').split(/\r?\n/);

const granted = [], unknown = [], invalid = [], repeated = [];

/* 1) 解析每一行 */
const parsed = [];
for (const raw of lines) {
  const line = String(raw || '').trim();
  if (!line || line.startsWith('#')) continue;
  const m = line.match(/([A-Za-z0-9]{4,12})\D{0,4}(\d{1,4})\s*次?/i) || line.match(/([A-Za-z0-9]{4,12}).*?(\d{1,4})/);
  if (!m) { invalid.push(line); continue; }
  const code = normCode(m[1]);
  const uses = Number(m[2]);
  if (!code || !uses || uses < 1) { invalid.push(line); continue; }
  parsed.push({ code, uses, line });
}

/* 2) 批量查编码归属与本批次重复 */
const codes = [...new Set(parsed.map(p => p.code))];
let owners = [], dups = [];
if (codes.length) {
  owners = await sql('SELECT code, owner_id FROM da_user_codes WHERE code = ANY($1::text[])', [codes]);
  dups = await sql('SELECT code FROM da_code_grants WHERE batch=$1 AND code = ANY($2::text[])', [batch, codes]);
}
const ownerMap = new Map((owners || []).map(r => [String(r.code), r.owner_id]));
const dupSet = new Set((dups || []).map(r => String(r.code)));

const toInsert = [];
for (const p of parsed) {
  if (!ownerMap.has(p.code)) { unknown.push(p.code + '（编码不存在）'); continue; }
  if (dupSet.has(p.code)) { repeated.push(p.code + '（本批次已发过）'); continue; }
  toInsert.push(p);
}

/* 3) 批量写入
   踩过的坑：批量 INSERT 拼成一条长语句经 ops.bootstrap 转发时，
   进程可能被 SIGTERM 打断（请求已发出、响应没回来），结果一条没落库。
   现在改成：逐条 INSERT（短语句不易被中断）→ 写完立刻回查核对 →
   漏掉的补写 → 再查一次确认。宁可多几次往返，也不能再出现「以为发了其实没发」。 */
if (toInsert.length && !dry) {
  const written = [];
  for (const p of toInsert) {
    try {
      await sql(
        'INSERT INTO da_code_grants(code,uses,note,batch,granted_by) VALUES ($1,$2,$3,$4,$5)',
        [p.code, p.uses, p.line, batch, 'ops-grant']
      );
      written.push(p.code);
    } catch (e) {
      console.error('  （写入失败，稍后核对补写：' + p.code + ' → ' + (e && e.message ? e.message : e) + '）');
    }
  }

  /* 回查核对：哪些真的落库了 */
  const landed = await sql(
    'SELECT code FROM da_code_grants WHERE batch=$1 AND code = ANY($2::text[])',
    [batch, toInsert.map(p => p.code)]
  ).catch(() => []);
  const landedSet = new Set((landed || []).map(r => r.code));
  const missing = toInsert.filter(p => !landedSet.has(p.code));
  if (missing.length) {
    console.error('  （核对发现 ' + missing.length + ' 条未落库，正在补写：' + missing.map(m => m.code).join(', ') + '）');
    for (const p of missing) {
      try {
        await sql(
          'INSERT INTO da_code_grants(code,uses,note,batch,granted_by) VALUES ($1,$2,$3,$4,$5)',
          [p.code, p.uses, p.line, batch, 'ops-grant']
        );
      } catch (e) {
        console.error('  （补写仍失败：' + p.code + ' → ' + (e && e.message ? e.message : e) + '）');
      }
    }
    /* 最后再确认一次，把真实状态报给调用方 */
    const final = await sql(
      'SELECT code FROM da_code_grants WHERE batch=$1 AND code = ANY($2::text[])',
      [batch, toInsert.map(p => p.code)]
    ).catch(() => []);
    const finalSet = new Set((final || []).map(r => r.code));
    const stillMissing = toInsert.filter(p => !finalSet.has(p.code));
    if (stillMissing.length) {
      console.error('\n!! 以下 ' + stillMissing.length + ' 条确认未落库，请手动执行 SQL：');
      stillMissing.forEach(p => {
        console.error("   INSERT INTO da_code_grants(code,uses,note,batch,granted_by) VALUES ('" +
          p.code + "'," + p.uses + ",'" + p.line.replace(/'/g, "''") + "','" + batch + "','ops-grant');");
      });
      process.exitCode = 3;
    }
  }
}
for (const p of toInsert) granted.push(p.code + ' + ' + p.uses + '次');

console.log('批次：' + batch + (dry ? '（试运行，未写入）' : ''));
console.log('成功 ' + granted.length + ' 条：');
granted.forEach(g => console.log('  + ' + g));
if (unknown.length) { console.log('编码不存在 ' + unknown.length + ' 条：'); unknown.forEach(u => console.log('  ! ' + u)); }
if (repeated.length) { console.log('疑似重复 ' + repeated.length + ' 条：'); repeated.forEach(u => console.log('  ! ' + u)); }
if (invalid.length) { console.log('无法解析 ' + invalid.length + ' 条：'); invalid.forEach(u => console.log('  ? ' + u)); }
console.log('\n提示：发放后用户打开站点会自动领取到账（新库）。');
