/* 每日自动备份：把核心表打包成 JSON，发送到 BACKUP_WEBHOOK_URL。
   未配置外部存储时只写审计日志。Vercel Cron 用 Authorization: Bearer $CRON_SECRET 调用。 */
const { json, bad, env, sql, audit, ensureSecrets } = require('../lib/da-lib.js');

const TABLES = ['da_users', 'da_user_codes', 'da_quota', 'da_code_grants', 'da_code_grant_claims', 'da_config', 'letters'];

module.exports = async function handler(req, res) {
  await ensureSecrets();
  const secret = env('CRON_SECRET');
  const auth = (req.headers && (req.headers.authorization || req.headers.Authorization)) || '';
  if (!secret || auth !== 'Bearer ' + secret) {
    res.status(403).json({ ok: false, error: 'FORBIDDEN', message: '无权执行备份' });
    return;
  }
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
    res.status(200).json({ ok: true, at: started, counts: payload.counts, delivered: !!url });
  } catch (e) {
    await audit('daily_backup_failed', { message: String(e?.message || e).slice(0, 400) }, 'error');
    res.status(500).json({ ok: false, error: 'BACKUP_FAILED', message: String(e?.message || e).slice(0, 200) });
  }
};
