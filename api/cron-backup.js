/* 每日自动备份：把核心表打包成 JSON，发送到 BACKUP_WEBHOOK_URL。
   未配置外部存储时只写审计日志（至少能发现备份任务是否在跑）。
   Vercel Cron 会用 Authorization: Bearer $CRON_SECRET 调用。 */
const { json, bad, env, sql, audit } = require('../lib/da-lib.js');

const TABLES = ['da_users', 'da_user_codes', 'da_quota', 'da_code_grants', 'da_code_grant_claims', 'da_config', 'letters'];

async function handler(req) {
  if (req.method !== 'GET' && req.method !== 'POST') return json({ ok: false }, 405);
  const secret = env('CRON_SECRET');
  const auth = req.headers.get('authorization') || '';
  if (!secret || auth !== 'Bearer ' + secret) return bad('无权执行备份', 403, 'FORBIDDEN');

  const started = new Date().toISOString();
  try {
    const dump = {};
    for (const t of TABLES) dump[t] = (await sql('SELECT * FROM ' + t)).rows || [];
    const payload = {
      app: 'dimension-anchor', at: started,
      counts: Object.fromEntries(Object.entries(dump).map(([k, v]) => [k, v.length])),
      tables: dump
    };
    const url = env('BACKUP_WEBHOOK_URL');
    if (url) {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env('BACKUP_WEBHOOK_TOKEN', secret) },
        body: JSON.stringify(payload)
      });
      if (!r.ok) throw new Error('备份投递失败: HTTP ' + r.status);
    }
    await audit('daily_backup', { counts: payload.counts, delivered: !!url }, 'info');
    return json({ ok: true, at: started, counts: payload.counts, delivered: !!url });
  } catch (e) {
    await audit('daily_backup_failed', { message: String(e?.message || e).slice(0, 400) }, 'error');
    return bad('备份失败：' + String(e?.message || e).slice(0, 200), 500, 'BACKUP_FAILED');
  }
}

module.exports = handler;
