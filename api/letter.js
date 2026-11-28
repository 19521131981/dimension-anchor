/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR · 星际通讯局信件生成（Vercel Serverless）
   两段式：先出信件内核（spine / 张力 / 每张牌的功能与物象），
   再据此落笔成信。提示词、校验、归一化都在 lib/letter-core.js，
   与本地 server.js 完全同一份。
   ══════════════════════════════════════════════════════════════════════ */
'use strict';
const CORE = require('../lib/interpret-core');
const LETTER = require('../lib/letter-core');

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
    const facts = LETTER.resolveCards(ctx.cards, ctx.length);
    if (!facts || !facts.length) {
      res.status(200).json({ ok: false, error: '牌面数据不完整，请重新抽一次牌' });
      return;
    }

    /* ① 内核：这一封信真正在说什么 */
    const kp = LETTER.kernelPrompt(ctx, facts);
    let kernel = null;
    for (let i = 0; i < 2 && !kernel; i++) {
      const kr = await call([
        { role: 'system', content: kp.system },
        { role: 'user', content: kp.user }
      ], { temperature: 0.62, maxTokens: 1400 });
      const kj = CORE.parseJSON(kr.text);
      if (kj && (kj.spine || (kj.cards || []).length)) kernel = kj;
    }
    if (!kernel) {
      res.status(200).json({ ok: false, error: '信件内核没有产出，请重试' });
      return;
    }

    /* ② 成文：按内核落笔 */
    const bp = LETTER.letterPrompt(ctx, facts, kernel);
    const callLetter = (issues) => call([
      { role: 'system', content: bp.system },
      {
        role: 'user',
        content: bp.user + (issues ? '\n\n【上一稿的问题，这一稿必须改掉】' + issues : '')
      }
    ], { temperature: 0.92, maxTokens: 2600 });

    let r = await callLetter('');
    let j = null, err = null;
    try {
      j = CORE.parseJSON(r.text);
      err = LETTER.validateLetter(j, ctx.length);
    } catch (e) { err = e.message; }
    if (err) {
      r = await callLetter(err);
      try {
        j = CORE.parseJSON(r.text);
        err = LETTER.validateLetter(j, ctx.length);
      } catch (e2) { err = e2.message; }
    }
    if (err || !j) {
      res.status(200).json({ ok: false, error: '信件生成未通过校验：' + (err || '未知原因') });
      return;
    }
    res.status(200).json({
      ok: true, model: r.model,
      letter: LETTER.normalizeLetter(j, ctx),
      usage: r.usage
    });
  } catch (e) {
    res.status(200).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};
