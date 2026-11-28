/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR · 连续追问（Vercel Serverless）
   牌阵不变，只针对用户新问的那一点继续回答。
   ══════════════════════════════════════════════════════════════════════ */
'use strict';
const CORE = require('../lib/interpret-core');

const ALLOWED_ORIGINS = ['https://dimanchor.xyz', 'https://dimension-anchor.vercel.app'];

module.exports = async function (req, res) {
  const origin = (req.headers && req.headers.origin) || '';
  res.setHeader('Access-Control-Allow-Origin',
    ALLOWED_ORIGINS.indexOf(origin) >= 0 ? origin : ALLOWED_ORIGINS[0]);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method Not Allowed' }); return; }

  const CH = CORE.channel();
  if (!CH) { res.status(200).json({ ok: false, error: 'AI 通道未配置（缺少服务端密钥）' }); return; }

  let ctx = null;
  try {
    ctx = typeof req.body === 'object' && req.body ? req.body : JSON.parse(req.body || '{}');
  } catch (e) {
    res.status(200).json({ ok: false, error: '请求体解析失败' });
    return;
  }

  const call = CORE.callModelWith({ key: CH.key, model: CH.model, host: CH.host, path: CH.path });

  try {
    const pr = CORE.askPrompt(ctx);
    const r = await call([
      { role: 'system', content: pr.system },
      { role: 'user', content: pr.user }
    ], { temperature: 0.85, maxTokens: 1200 });
    const j = CORE.parseJSON(r.text);
    const text = String((j && j.text) || '').trim();
    if (!text) { res.status(200).json({ ok: false, error: '回复内容为空', model: r.model }); return; }
    res.status(200).json({ ok: true, model: r.model, text: text });
  } catch (e) {
    res.status(200).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};
