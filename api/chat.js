/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR · 实时传讯接口（Vercel Serverless）
   前端 /api/chat：带上角色档案与最近 24 条消息，要一句角色的回复。
   提示词与输出结构都来自 lib/interpret-core.js，与本地 server.js 一致。
   ══════════════════════════════════════════════════════════════════════ */
'use strict';
const CORE = require('../lib/interpret-core');

const ALLOWED_ORIGINS = ['https://dimanchor.xyz', 'https://dimension-anchor.vercel.app'];

function cors(req, res) {
  const origin = (req.headers && req.headers.origin) || '';
  res.setHeader('Access-Control-Allow-Origin',
    ALLOWED_ORIGINS.indexOf(origin) >= 0 ? origin : ALLOWED_ORIGINS[0]);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

module.exports = async function (req, res) {
  cors(req, res);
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
    const pr = CORE.chatPrompt(ctx);
    const msgs = [{ role: 'system', content: pr.system }];
    if (ctx.profile) msgs.push({ role: 'system', content: '角色档案：' + ctx.profile });
    if (ctx.link && (ctx.link.subjectName || ctx.link.background)) {
      msgs.push({
        role: 'system',
        content: '你们的关系背景：' + [ctx.link.relation, ctx.link.background].filter(Boolean).join('｜')
      });
    }
    (ctx.messages || []).forEach((m) => {
      msgs.push({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content || '') });
    });

    const r = await call(msgs, { temperature: 0.95, maxTokens: 600 });
    const j = CORE.parseJSON(r.text);
    const text = String((j && j.text) || '').trim();
    if (!text) { res.status(200).json({ ok: false, error: '回复内容为空', model: r.model }); return; }
    res.status(200).json({ ok: true, model: r.model, text: text });
  } catch (e) {
    res.status(200).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};
