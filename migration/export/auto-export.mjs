#!/usr/bin/env node
/**
 * 自动导出监听器 v2
 * 就绪信号：认证发码链路（空/非法号码请求，不真发短信）
 *   返回 400 INVALID_ARGUMENT → PG 环境已 res_start（活着），立即导出
 *   返回 429 RESOURCE_EXHAUSTED → PG 环境仍 res_stopped
 * 导出：所有 public 表 CSV+JSON；auth.users 需后台 SQL 控制台补导
 */
import fs from 'node:fs';
import path from 'node:path';

const KEY = 'wbpk_gwulqLjj4p42vvyAlU0zBS_trGbctB22q1XHOu1O54SMyjL9w1PTrNa';
const ENDPOINT = 'https://hall-of-constellations.app.workbuddy.host';
const OUT = process.env.LEGACY_EXPORT_DIR ||
  '/Users/Admin/WorkBuddy/2026-11-07-15-18-14/migration/legacy-export';

const TABLES = [
  'da_user_codes', 'da_quota', 'da_code_grants', 'da_code_grant_claims',
  'da_config', 'letters', 'da_codes', 'da_redemptions', 'da_entitlements',
  'da_backups', 'da_ask_log', 'da_err', 'da_visit', 'da_admins'
];

fs.mkdirSync(OUT, { recursive: true });

function toCsv(rows) {
  if (!rows.length) return '';
  const cols = [...new Set(rows.flatMap(r => Object.keys(r)))];
  const cell = v => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [cols.join(',')].concat(rows.map(r => cols.map(c => cell(r[c])).join(','))).join('\n') + '\n';
}

async function probe() {
  // 就绪信号：数据面是否还报资源隔离（402）。这是真正需要恢复的东西。
  const res = await fetch(`${ENDPOINT}/.cloud/database/rest/da_user_codes?select=*&limit=1`, {
    headers: { 'x-wb-webapp-access-key': KEY }
  });
  const text = await res.text();
  const isolated = text.includes('DATABASE_RESOURCE_ISOLATED');
  const alive = !isolated && res.status !== 429;
  return { status: res.status, alive, code: isolated ? 'DATABASE_RESOURCE_ISOLATED' : ('HTTP_' + res.status), body: text.slice(0, 240) };
}

async function pull(table) {
  const res = await fetch(`${ENDPOINT}/.cloud/database/rest/${table}?select=*&limit=100000`, {
    headers: { 'x-wb-webapp-access-key': KEY }
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, body: text.slice(0, 200) };
  let json; try { json = JSON.parse(text); } catch { return { ok: false, status: res.status, body: 'bad json' }; }
  const rows = Array.isArray(json) ? json : (json.data || []);
  fs.writeFileSync(path.join(OUT, table + '.json'), JSON.stringify(rows, null, 2));
  fs.writeFileSync(path.join(OUT, table + '.csv'), toCsv(rows));
  return { ok: true, count: rows.length };
}

const status = {
  started: new Date().toISOString(), pgState: '', alive: false, lastProbe: '', exported: {},
  log: [], note: ''
};
function writeStatus() {
  fs.writeFileSync(path.join(OUT, '_status.json'), JSON.stringify(status, null, 2));
}

let alive = false;
writeStatus();
console.log('[watch2] 就绪信号=发码链路参数校验；每 30 秒探测');

async function tick() {
  const p = await probe().catch(e => ({ status: 0, alive: false, pgState: 'ERR', body: String(e.message || e) }));
  const line = new Date().toISOString() + ' → HTTP ' + p.status + ' ' + p.code +
    (p.pgState ? ' PG=' + p.pgState : '') + (p.alive ? ' ALIVE' : '');
  if (status.log[status.log.length - 1] !== line) {
    status.log.push(line); if (status.log.length > 400) status.log.shift();
    console.log('[watch2] ' + line);
  }
  status.lastProbe = line; status.pgState = p.pgState || status.pgState;
  if (p.alive && !alive) {
    alive = true; status.alive = true;
    console.log('[watch2] PG 环境已恢复，开始导出');
    for (const t of TABLES) {
      const r = await pull(t).catch(e => ({ ok: false, body: String(e.message || e) }));
      status.exported[t] = r.ok ? r.count : 'failed: ' + (r.body || r.status);
      console.log('[watch2] ' + t + ' → ' + (r.ok ? r.count + ' rows' : 'FAILED ' + (r.body || '')));
    }
    status.note = '导出完成；auth.users 需后台 SQL 控制台单独导出';
    writeStatus();
    console.log('[watch2] 全部完成');
    return;
  }
  writeStatus();
}

setInterval(() => { tick().catch(e => console.error('[watch2] err', e.message)); }, 30000);
tick().catch(e => console.error('[watch2] err', e.message));
