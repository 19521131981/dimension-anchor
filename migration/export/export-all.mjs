#!/usr/bin/env node
/**
 * 全量导出：调用临时函数 da_ops_dump 把每张表拉成本地 JSON + CSV。
 * 流式落盘，不占用对话上下文。
 */
import fs from 'node:fs';
import path from 'node:path';

const KEY = 'wbpk_gwulqLjj4p42vvyAlU0zBS_trGbctB22q1XHOu1O54SMyjL9w1PTrNa';
const ENDPOINT = 'https://hall-of-constellations.app.workbuddy.host/.cloud/database/rest/rpc/da_ops_dump';
const OUT = process.env.LEGACY_EXPORT_DIR ||
  '/Users/Admin/WorkBuddy/2026-11-07-15-18-14/migration/legacy-export';

const TABLES = [
  'auth_users', 'da_user_codes', 'da_quota', 'da_code_grants', 'da_code_grant_claims',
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

const summary = {};
for (const t of TABLES) {
  try {
    const res = await fetch(`${ENDPOINT}?p_table=${encodeURIComponent(t)}`, {
      headers: { 'x-wb-webapp-access-key': KEY }
    });
    const text = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + text.slice(0, 120));
    let payload = JSON.parse(text);
    if (typeof payload === 'string') payload = JSON.parse(payload);
    const rows = Array.isArray(payload) ? payload : (payload.data || []);
    fs.writeFileSync(path.join(OUT, t + '.json'), JSON.stringify(rows, null, 2));
    fs.writeFileSync(path.join(OUT, t + '.csv'), toCsv(rows));
    summary[t] = rows.length;
    console.log(t.padEnd(24) + rows.length + ' rows  ' + fs.statSync(path.join(OUT, t + '.json')).size + ' bytes');
  } catch (e) {
    summary[t] = 'FAILED: ' + e.message;
    console.log(t.padEnd(24) + summary[t]);
  }
}
fs.writeFileSync(path.join(OUT, '_export_summary.json'), JSON.stringify({ at: new Date().toISOString(), summary }, null, 2));
console.log('\n导出目录: ' + OUT);
