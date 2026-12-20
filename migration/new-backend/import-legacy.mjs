#!/usr/bin/env node
/**
 * DIMENSION ANCHOR · 存量数据导入器
 * 读取 migration/legacy-export/*.csv，生成 import.sql；--apply 时直接写入 Neon/Supabase。
 * 只依赖 Node 20+ 内置模块。
 *
 * 用法：
 *   node import-legacy.mjs                       # 只生成 SQL 与报告
 *   DATABASE_URL='postgresql://...' node import-legacy.mjs --apply
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const EXPORT_DIR = process.env.LEGACY_EXPORT_DIR || path.resolve(HERE, '..', 'legacy-export');
const OUT_SQL = path.join(HERE, 'import.sql');
const OUT_REPORT = path.join(HERE, 'migration-report.json');

/* ── 小工具 ───────────────────────────────────────────────────── */
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* ignore */ }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const head = (rows.shift() || []).map(h => String(h).replace(/^\uFEFF/, '').trim());
  return rows.filter(r => r.some(v => String(v).trim() !== ''))
    .map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}
function readTable(name, aliases = []) {
  for (const file of [name + '.csv', ...aliases.map(a => a + '.csv')]) {
    const p = path.join(EXPORT_DIR, file);
    if (fs.existsSync(p)) return parseCsv(fs.readFileSync(p, 'utf8'));
  }
  return null;
}
function pick(row, ...keys) {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== '') return row[k];
  }
  return '';
}
function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('0086')) d = d.slice(4);
  if (d.length === 13 && d.startsWith('86')) return '+86 ' + d.slice(2);
  if (d.length === 11 && d.startsWith('1')) return '+86 ' + d;
  return '+' + d;
}
function normCode(v) {
  let c = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.startsWith('DA')) c = c.slice(2);
  return c.slice(0, 6) || null;
}
function lit(v) {
  if (v === null || v === undefined || v === '') return 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}
function num(v, fallback = 0) {
  const n = Number(String(v ?? '').replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) ? n : fallback;
}
function ts(v) {
  if (!v) return 'NULL';
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return 'to_timestamp(' + (Number(s) > 1e12 ? Number(s) / 1000 : Number(s)) + ')';
  return lit(s);
}
/* 新库 letters.at / updated_at / sent_at 是 bigint 毫秒时间戳（前端 Date.now() 口径），
   旧库只有 ISO 时间戳。直接喂 num() 会得到 NaN→0，122 封信的时间与排序会全部丢失。 */
function epochMs(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    return Math.floor(n > 1e11 ? n : n * 1000);
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
function jsonOrNull(v) {
  if (!v) return 'NULL';
  try { JSON.parse(v); return lit(v) + '::jsonb'; } catch { return lit(JSON.stringify(v)) + '::jsonb'; }
}
function bool(v) { return v === true || v === 'true' || v === '1' || v === 't' ? 'true' : 'false'; }

/* ── 读取导出 ─────────────────────────────────────────────────── */
const usersRaw = readTable('auth_users', ['users', 'auth.users']) || [];
const codesRaw = readTable('da_user_codes') || [];
const quotaRaw = readTable('da_quota') || [];
const grantsRaw = readTable('da_code_grants') || [];
const claimsRaw = readTable('da_code_grant_claims') || [];
const configRaw = readTable('da_config') || [];
const lettersRaw = readTable('letters') || [];
const legacyCodesRaw = readTable('da_codes') || [];
const redemptionsRaw = readTable('da_redemptions') || [];
const entitlementsRaw = readTable('da_entitlements') || [];
const backupsRaw = readTable('da_backups') || [];
const askRaw = readTable('da_ask_log') || [];
const errRaw = readTable('da_err') || [];
const visitRaw = readTable('da_visit') || [];
const adminsRaw = readTable('da_admins') || [];

const missing = [];
for (const [name, v] of Object.entries({ auth_users: usersRaw, da_user_codes: codesRaw, da_quota: quotaRaw, da_code_grants: grantsRaw })) {
  if (!v.length) missing.push(name);
}

/* ── 归一化 ───────────────────────────────────────────────────── */
const issues = [];
const users = new Map();
for (const r of usersRaw) {
  const id = String(pick(r, 'sub', 'id', 'owner_id', 'user_id') || '');
  const phone = normPhone(pick(r, 'phone_number', 'phone', 'mobile'));
  const email = String(pick(r, 'email') || '').toLowerCase();
  if (!id) { issues.push('用户行缺少稳定 id，已跳过'); continue; }
  if (!phone && !email) {
    /* 匿名/无登录标识的老账号：保留它的编码和余额，用占位账号承载，不能丢。 */
    issues.push('用户 ' + id + ' 既无手机号也无邮箱，保留为占位账号（不可登录）');
    users.set(id, {
      id, phone: null, email: null, status: 'system', legacy_id: id,
      created_at: pick(r, 'created_at'), last_login: pick(r, 'last_login')
    });
    continue;
  }
  users.set(id, {
    id, phone, email: email || null,
    status: String(pick(r, 'status') || 'active'),
    legacy_id: id,
    created_at: pick(r, 'created_at'),
    last_login: pick(r, 'last_login')
  });
}
/* 编码/余额/领取里出现、但 auth.users 里没有的 owner_id：同样建占位账号保住资产 */
const referenced = new Set([
  ...codesRaw.map(r => String(pick(r, 'owner_id', 'user_id') || '')),
  ...quotaRaw.map(r => String(pick(r, 'owner_id', 'user_id') || '')),
  ...claimsRaw.map(r => String(pick(r, 'owner_id', 'user_id') || ''))
].filter(Boolean));
for (const id of referenced) {
  if (!users.has(id)) {
    issues.push('owner_id ' + id + ' 不在用户表中，已建占位账号承载其编码与余额');
    users.set(id, { id, phone: null, email: null, status: 'system', legacy_id: id, created_at: '', last_login: '' });
  }
}
/* 编码表 owner_id 全部必须有归属（占位账号也算），否则编码会丢 */
for (const r of codesRaw) {
  const id = String(pick(r, 'owner_id', 'user_id', 'id') || '');
  if (id && !users.has(id)) {
    issues.push('编码表里的 owner_id ' + id + ' 没有任何归属账号，该编码无法迁移');
  }
}

const codeRows = [];
const seenCodes = new Map();
for (const r of codesRaw) {
  const owner = String(pick(r, 'owner_id', 'user_id') || '');
  const code = normCode(pick(r, 'code', 'user_code', 'da_code'));
  if (!owner || !code) continue;
  if (seenCodes.has(code) && seenCodes.get(code) !== owner) issues.push('编码 ' + code + ' 被多个用户占用');
  seenCodes.set(code, owner);
  codeRows.push({ owner_id: owner, code, created_at: pick(r, 'created_at') });
}

const quotaRows = quotaRaw.map(r => ({
  owner_id: String(pick(r, 'owner_id', 'user_id') || ''),
  free_left: num(pick(r, 'free_left', 'free'), 0),
  paid_left: num(pick(r, 'paid_left', 'paid'), 0),
  chat_count: num(pick(r, 'chat_count', 'chat'), 0),
  updated_at: pick(r, 'updated_at')
})).filter(r => r.owner_id);

const grantRows = grantsRaw.map(r => ({
  id: num(pick(r, 'id'), 0) || null,
  code: normCode(pick(r, 'code')) || String(pick(r, 'code') || '').slice(0, 16),
  uses: num(pick(r, 'uses'), 0),
  amount: pick(r, 'amount') ? num(pick(r, 'amount')) : null,
  note: pick(r, 'note') || null,
  batch: pick(r, 'batch') || null,
  granted_by: pick(r, 'granted_by') || null,
  created_at: pick(r, 'created_at')
}));

const claimRows = claimsRaw.map(r => ({
  grant_id: num(pick(r, 'grant_id', 'id')),
  owner_id: String(pick(r, 'owner_id', 'user_id') || ''),
  claimed_at: pick(r, 'claimed_at')
})).filter(r => r.grant_id && r.owner_id);

function insertSql(table, cols, rows, conflict) {
  if (!rows.length) return [];
  const out = [];
  const BATCH = 200;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const values = chunk.map(r => '(' + cols.map(c => r[c] === undefined ? 'NULL' : r[c]).join(',') + ')').join(',\n');
    const update = cols.filter(c => !conflict.includes(c)).map(c => c + '=EXCLUDED.' + c).join(',');
    out.push('INSERT INTO ' + table + ' (' + cols.join(',') + ') VALUES\n' + values +
      '\nON CONFLICT (' + conflict.join(',') + ')' + (update ? ' DO UPDATE SET ' + update : ' DO NOTHING') + ';');
  }
  return out;
}

/* ── 生成 SQL ─────────────────────────────────────────────────── */
const sql = ['-- 由 import-legacy.mjs 自动生成；请先审阅再执行。'];
sql.push(...insertSql('da_users',
  ['id', 'phone', 'email', 'status', 'legacy_id', 'created_at', 'last_login'],
  [...users.values()].map(u => ({
    id: lit(u.id), phone: u.phone ? lit(u.phone) : 'NULL', email: u.email ? lit(u.email) : 'NULL',
    status: lit(u.status), legacy_id: lit(u.legacy_id),
    created_at: u.created_at ? ts(u.created_at) : 'now()', last_login: ts(u.last_login)
  })), ['id']));
sql.push(...insertSql('da_user_codes', ['owner_id', 'code', 'created_at'],
  codeRows.map(r => ({ owner_id: lit(r.owner_id), code: lit(r.code), created_at: r.created_at ? ts(r.created_at) : 'now()' })), ['owner_id']));
sql.push(...insertSql('da_quota', ['owner_id', 'free_left', 'paid_left', 'chat_count', 'updated_at'],
  quotaRows.map(r => ({ owner_id: lit(r.owner_id), free_left: String(r.free_left), paid_left: String(r.paid_left),
    chat_count: String(r.chat_count), updated_at: ts(r.updated_at) })), ['owner_id']));
sql.push(...insertSql('da_code_grants', ['id', 'code', 'uses', 'amount', 'note', 'batch', 'granted_by', 'created_at'],
  grantRows.map(r => ({ id: r.id ? String(r.id) : 'DEFAULT', code: lit(r.code), uses: String(r.uses),
    amount: r.amount === null ? 'NULL' : String(r.amount), note: r.note ? lit(r.note) : 'NULL',
    batch: r.batch ? lit(r.batch) : 'NULL', granted_by: r.granted_by ? lit(r.granted_by) : 'NULL',
    created_at: ts(r.created_at) })), ['id']));
sql.push(...insertSql('da_code_grant_claims', ['grant_id', 'owner_id', 'claimed_at'],
  claimRows.map(r => ({ grant_id: String(r.grant_id), owner_id: lit(r.owner_id), claimed_at: ts(r.claimed_at) })),
  ['grant_id', 'owner_id']));
sql.push(...insertSql('da_config', ['key', 'value', 'created_at'],
  configRaw.map(r => ({ key: lit(pick(r, 'key')), value: pick(r, 'value') ? lit(pick(r, 'value')) : 'NULL',
    created_at: ts(pick(r, 'created_at')) })).filter(r => r.key !== 'NULL'), ['key']));
sql.push(...insertSql('letters', ['id', 'lid', 'user_id', 'device_id', 'direction', 'status', 'title', 'greeting', 'body',
  'signature', 'mood', 'letter_type', 'char_id', 'char_name', 'relation_cn', 'theme_key', 'faved', 'source', 'model',
  'reply_to', 'date_key', 'payload', 'cards', 'at', 'updated_at', 'sent_at'],
  lettersRaw.map(r => ({
    id: lit(pick(r, 'id', 'lid')), lid: pick(r, 'lid', 'id') ? lit(pick(r, 'lid', 'id')) : 'NULL',
    user_id: pick(r, 'user_id') ? lit(pick(r, 'user_id')) : 'NULL',
    device_id: pick(r, 'device_id') ? lit(pick(r, 'device_id')) : 'NULL',
    direction: pick(r, 'direction') ? lit(pick(r, 'direction')) : 'NULL',
    status: pick(r, 'status') ? lit(pick(r, 'status')) : 'NULL',
    title: pick(r, 'title') ? lit(pick(r, 'title')) : 'NULL',
    greeting: pick(r, 'greeting') ? lit(pick(r, 'greeting')) : 'NULL',
    body: pick(r, 'body') ? lit(pick(r, 'body')) : 'NULL',
    signature: pick(r, 'signature') ? lit(pick(r, 'signature')) : 'NULL',
    mood: pick(r, 'mood') ? lit(pick(r, 'mood')) : 'NULL',
    letter_type: pick(r, 'letter_type', 'letterType') ? lit(pick(r, 'letter_type', 'letterType')) : 'NULL',
    char_id: pick(r, 'char_id', 'charId') ? lit(pick(r, 'char_id', 'charId')) : 'NULL',
    char_name: pick(r, 'char_name', 'charName') ? lit(pick(r, 'char_name', 'charName')) : 'NULL',
    relation_cn: pick(r, 'relation_cn', 'relationCn') ? lit(pick(r, 'relation_cn', 'relationCn')) : 'NULL',
    theme_key: pick(r, 'theme_key', 'themeKey') ? lit(pick(r, 'theme_key', 'themeKey')) : 'NULL',
    faved: bool(pick(r, 'faved')), source: pick(r, 'source') ? lit(pick(r, 'source')) : 'NULL',
    model: pick(r, 'model') ? lit(pick(r, 'model')) : 'NULL',
    reply_to: pick(r, 'reply_to', 'replyTo') ? lit(pick(r, 'reply_to', 'replyTo')) : 'NULL',
    date_key: pick(r, 'date_key', 'dateKey') ? lit(pick(r, 'date_key', 'dateKey')) : 'NULL',
    payload: jsonOrNull(pick(r, 'payload')), cards: jsonOrNull(pick(r, 'cards')),
    /* 旧库信件用 created_at/updated_at（ISO），新库用 at/updated_at（毫秒）；
       寄出时间 sent_at 取寄出信的 updated_at，收到信没有寄出动作故为 NULL。 */
    at: epochMs(pick(r, 'at') || pick(r, 'created_at')) === null
      ? 'NULL' : String(epochMs(pick(r, 'at') || pick(r, 'created_at'))),
    updated_at: epochMs(pick(r, 'updated_at') || pick(r, 'created_at')) === null
      ? 'NULL' : String(epochMs(pick(r, 'updated_at') || pick(r, 'created_at'))),
    sent_at: (String(pick(r, 'direction') || '').toLowerCase() === 'out'
      && epochMs(pick(r, 'updated_at') || pick(r, 'created_at')) !== null)
      ? String(epochMs(pick(r, 'updated_at') || pick(r, 'created_at'))) : 'NULL'
  })), ['id']));
sql.push(...insertSql('da_codes', ['id', 'code_hash', 'batch_id', 'label', 'hint', 'expires_at', 'max_uses', 'used_count', 'grant_days', 'disabled', 'created_at'],
  legacyCodesRaw.map(r => ({
    id: String(num(pick(r, 'id'), 0) || 0) === '0' ? 'DEFAULT' : String(num(pick(r, 'id'))),
    code_hash: lit(pick(r, 'code_hash')), batch_id: lit(pick(r, 'batch_id')), label: lit(pick(r, 'label')),
    hint: lit(pick(r, 'hint')), expires_at: ts(pick(r, 'expires_at')), max_uses: String(num(pick(r, 'max_uses'), 1)),
    used_count: String(num(pick(r, 'used_count'))), grant_days: String(num(pick(r, 'grant_days'))),
    disabled: bool(pick(r, 'disabled')), created_at: ts(pick(r, 'created_at'))
  })), ['code_hash']));
/* 备份：旧库 slot/payload(text) → 新库 kind/payload(jsonb)。旧库 payload 本身就是
   一段 JSON（DA_STORE.exportAll() 的快照），转 jsonb 后内容不丢。 */
sql.push(...insertSql('da_backups', ['id', 'owner_id', 'kind', 'payload', 'created_at'],
  backupsRaw.map(r => ({
    id: String(num(pick(r, 'id'), 0) || 0) === '0' ? 'DEFAULT' : String(num(pick(r, 'id'))),
    owner_id: pick(r, 'owner_id') ? lit(pick(r, 'owner_id')) : 'NULL',
    kind: lit(pick(r, 'slot', 'kind') || 'main'),
    payload: jsonOrNull(pick(r, 'payload')),
    created_at: ts(pick(r, 'created_at'))
  })), ['id']));

/* 序列对齐：显式写入 id 后，bigserial 的 nextval 仍从 1 开始，
   站点后续自增插入会撞主键。这里把序列推到已导入的最大 id。 */
const seqFix = [
  ['da_code_grants', 'id'],
  ['da_codes', 'id'],
  ['da_entitlements', 'id'],
  ['da_backups', 'id'],
  ['da_ask_log', 'id'],
  ['da_err', 'id'],
  ['da_visit', 'id']
];
for (const [tbl, col] of seqFix) {
  /* da_code_grant_claims 是复合主键、没有 id 列，不要参与序列修正 */
  sql.push("SELECT setval(pg_get_serial_sequence('" + tbl + "','" + col + "'), " +
    "COALESCE((SELECT max(" + col + ") FROM " + tbl + "), 1), true);");
}

fs.writeFileSync(OUT_SQL, sql.join('\n\n') + '\n', 'utf8');

/* ── 校验 ─────────────────────────────────────────────────────── */
const report = {
  generated_at: new Date().toISOString(),
  source_dir: EXPORT_DIR,
  counts: {
    users: users.size, codes: codeRows.length, quota: quotaRows.length,
    grants: grantRows.length, claims: claimRows.length, config: configRaw.length,
    letters: lettersRaw.length, legacy_codes: legacyCodesRaw.length
  },
  missing_exports: missing,
  issues: issues.slice(0, 200),
  one_to_one: {
    ok: codeRows.every(c => users.has(c.owner_id)) && new Set(codeRows.map(c => c.code)).size === codeRows.length,
    code_without_user: codeRows.filter(c => !users.has(c.owner_id)).map(c => c.code),
    duplicate_codes: [...seenCodes.keys()].filter(k => codeRows.filter(c => c.code === k).length > 1)
  },
  sql_file: OUT_SQL
};
fs.writeFileSync(OUT_REPORT, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

/* ── 可选：直接执行 ───────────────────────────────────────────── */
if (process.argv.includes('--apply')) {
  const url = process.env.DATABASE_URL;
  if (!url) { console.error('缺少 DATABASE_URL，未执行写入'); process.exit(2); }
  const u = new URL(url);
  const auth = 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password)).toString('base64');
  const endpoint = u.hostname.includes('neon.tech')
    ? 'https://' + u.hostname + '/sql'
    : url.replace(/\/$/, '') + '/sql';
  for (const statement of sql.filter(s => !s.startsWith('--'))) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: statement })
    });
    const text = await res.text();
    if (!res.ok) { console.error('导入失败:', text.slice(0, 500)); process.exit(1); }
  }
  console.log('导入完成，共 ' + sql.filter(s => !s.startsWith('--')).length + ' 批');
}
