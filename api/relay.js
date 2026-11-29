/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR · 实时传讯中转（Vercel Serverless）
   提示词由前端按角色档案与星象注记组装，服务端只做带 Key 的安全中转，
   与本地 server.js 的 /api/relay 行为一致。
   ══════════════════════════════════════════════════════════════════════ */
'use strict';
const CORE = require('../lib/interpret-core');

const ALLOWED_ORIGINS = ['https://dimanchor.xyz', 'https://dimension-anchor.vercel.app'];

/* 直播式生成有时要十几秒，默认 10s 会被切断 */
module.exports.config = { maxDuration: 60 };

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
    /* DeepSeek 要求：用了 response_format=json_object，prompt 里就必须出现 "json" 字样，
       否则直接 400。传讯的 system 是前端按角色档案临时拼的，不一定带这个词，
       这里统一补一句，保证解析格式稳定。 */
    const sys = String(ctx.system || '');
    const sysFinal = /json/i.test(sys) ? sys : sys + '\n\n只输出 JSON：{"text":"你要说的话"}';

    const r = await call([
      { role: 'system', content: sysFinal },
      { role: 'user', content: String(ctx.user || '') }
    ], {
      temperature: Math.min(1.2, Number(ctx.temperature) || 0.95),
      maxTokens: Math.min(900, Number(ctx.maxTokens) || 300)
    });
    const j = CORE.parseJSON(r.text);
    const text = String((j && j.text) || '').trim();
    if (!text) { res.status(200).json({ ok: false, error: '回复内容为空', model: r.model }); return; }
    res.status(200).json({ ok: true, model: r.model, text: text });
  } catch (e) {
    res.status(200).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};
