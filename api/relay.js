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
    /* 支持两种入参：
       1) 标准 messages 数组（推荐，含完整对话历史）
       2) 旧的 system + user 两段式（兼容） */
    let messages = Array.isArray(ctx.messages) && ctx.messages.length
      ? ctx.messages.map(m => ({ role: m.role, content: String(m.content || '') }))
      : null;

    if (!messages) {
      const sys = String(ctx.system || '');
      const sysFinal = /json/i.test(sys) ? sys : sys + '\n\n只输出 JSON：{"text":"你要说的话"}';
      messages = [
        { role: 'system', content: sysFinal },
        { role: 'user', content: String(ctx.user || '') }
      ];
    }

    /* DeepSeek 要求：开了 json_object 模式，prompt 里必须出现 "json" 字样 */
    const sysMsg = messages.find(m => m.role === 'system');
    if (sysMsg && !/json/i.test(sysMsg.content)) {
      sysMsg.content += '\n\n只输出 JSON：{"text":"你要说的话"}';
    }

    const opt = {
      temperature: Math.min(1.2, Number(ctx.temperature) || 0.95),
      maxTokens: Math.min(900, Number(ctx.maxTokens) || 300),
      /* 长提示词下强制 json_object 容易吐空格；结构化由前端解析。 */
      json: false
    };

    /* 模型偶尔会回空或回不出 text。先原样重试一次——
       用户要的是 TA 说一句话，不是一个错误提示。重试仍失败才如实返回错误。 */
    let r = null, text = '';
    /* raw=1：前端自己解析结构化结果（一轮多条 + 牌意状态）。
       服务端不能先拆成 {text}，否则 messages 数组会被整段当成一句话。 */
    const raw = ctx.raw === true || ctx.raw === 1;
    for (let attempt = 0; attempt < 2; attempt++) {
      r = await call(messages, opt);
      if (raw) {
        text = String(r.text || '').trim();
      } else {
        const j = CORE.parseJSON(r.text);
        text = String((j && j.text) || (j && j.content) || '').trim();
        if (!text) text = String(r.text || '').trim();
      }
      if (text) break;
    }
    if (!text) { res.status(200).json({ ok: false, error: '传讯没有返回内容', model: r && r.model }); return; }
    res.status(200).json({ ok: true, model: r && r.model, text: text });
  } catch (e) {
    res.status(200).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};
