/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR · 解读生成接口（Vercel Serverless）
   与本地后端 server.js 共用 lib/interpret-core.js：同一提示词、同一输出检测。
   环境变量（Vercel 控制台配置，绝不写入代码与 Git）：
     DEEPSEEK_API_KEY —— DeepSeek API Key
     DEEPSEEK_MODEL   —— 可选，默认 deepseek-chat
   CORS：仅允许本站域名。
   ══════════════════════════════════════════════════════════════════════ */
'use strict';
const CORE = require('../lib/interpret-core');

const ALLOWED_ORIGINS = [
  'https://dimanchor.xyz',
  'https://dimension-anchor.vercel.app'
];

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

  /* 通道：自有密钥优先，其次用 Vercel AI Gateway 的项目 OIDC（自动注入） */
  const CH = CORE.channel();
  if (!CH) {
    res.status(200).json({ ok: false, error: 'AI 通道未配置（缺少服务端密钥）' });
    return;
  }

  let ctx = null;
  try {
    ctx = typeof req.body === 'object' && req.body ? req.body : JSON.parse(req.body || '{}');
  } catch (e) {
    res.status(200).json({ ok: false, error: '请求体解析失败' });
    return;
  }

  const callModel = CORE.callModelWith({
    key: CH.key,
    model: CH.model,
    host: CH.host,
    path: CH.path
  });

  try {
    const prompt = CORE.interpretPrompt(ctx);
    /* messages 必须是 {role, content} 数组：之前直接传两个字符串，
       DeepSeek 会返回 422（invalid type），表现为「云端永远失败、只剩本地推演」。 */
    const r = await callModel([
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user }
    ], { temperature: 0.92, maxTokens: 4096 });

    /* 解读必须由 DeepSeek 生成：解析失败 / 审校不通过都带拒因重试，
       最多 3 次。绝不返回「保留本地推演」让前端用规则引擎顶替。 */
    let last = r, chaptersOut = null, audit = null, rejects = [], rawSample = '', diagKeys = [];
    let msgs = [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user }
    ];
    for (let attempt = 0; attempt < 3; attempt++) {
      const rr = attempt === 0 ? r : await callModel(msgs, { temperature: 0.92, maxTokens: 4096 });
      last = rr;
      const parsed = CORE.parseJSON(rr.text);
      if (!parsed || !Array.isArray(parsed.chapters)) {
        /* 临时诊断：看模型到底吐了什么（只截取前 300 字，不含密钥） */
        if (!rawSample) rawSample = String(rr.text || '').slice(0, 8000);
        rejects.push('第' + (attempt + 1) + '次输出结构无法解析');
      } else {
        if (!rawSample) { diagKeys = (parsed.chapters || []).map((x) => (x && x.key) + ':' + (Array.isArray(x && x.blocks) ? x.blocks.length : typeof (x && x.blocks))); rawSample = JSON.stringify(parsed.chapters).slice(0, 600); }
        const ch = CORE.normalizeChapters(parsed.chapters);
        if (!diagKeys.length) diagKeys = ch.map((x) => x && x.key);
        const a = CORE.auditChapters(ch, ctx);
        if (!a.reject || !a.reject.length) {
          chaptersOut = ch; audit = a; break;
        }
        rejects.push(a.reject.join('；'));
      }
      console.log('[da-audit] attempt ' + (attempt + 1) + ' reject:', rejects[rejects.length - 1]);
      if (attempt < 2) {
        msgs = msgs.concat([
          { role: 'assistant', content: rr.text },
          { role: 'user', content: '【上一稿未通过，原因：' + rejects[rejects.length - 1] +
            '。请严格按输出要求重新生成：voice 的 quote6 必须 100–150 字，' +
            'analysis 里每张牌单独一段、每张 40–60 字，只输出 JSON。】' }
        ]);
      }
    }
    if (!chaptersOut) {
      res.status(200).json({ ok: false, error: '解读生成未通过校验（' + rejects[0] + '），请重试', attempts: 3, model: last && last.model, rawSample: rawSample, diagKeys: diagKeys });
      return;
    }
    if (audit.warns && audit.warns.length) {
      console.log('[da-audit] warns:', JSON.stringify(audit.warns));
    }
    res.status(200).json({
      ok: true, model: last && last.model, usage: last && last.usage,
      chapters: chaptersOut,
      auditWarns: audit.warns || []
    });
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e && e.message || e).slice(0, 200) });
  }
};
