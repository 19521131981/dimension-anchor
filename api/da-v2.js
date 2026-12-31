/* DIMENSION ANCHOR · 新鉴权 / 数据 / 模型统一入口
   Vercel Serverless Function（Node 运行时）：/api/da-v2?r=<route>
   所有登录与用户数据流量都走这里，不再访问已停机的 WorkBuddy 实例。 */
const {
  json, bad, env, sql, one, many, bearer, verifyJwt, requireUser,
  authSend, authVerify, callRpc, tableQuery, audit, sessionFor, ensureSecrets, exchangeLegacy,
  bindEmail, updateProfile, redeemCode
} = require('../lib/da-lib.js');
const CORE = require('../lib/interpret-core.js');

function send(res, out) {
  const status = out && out.status ? out.status : 200;
  const body = out && out.body !== undefined ? out.body : { ok: true };
  res.status(status).json(body);
}
function bodyOf(req) {
  const b = req && req.body;
  if (b === undefined || b === null) return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch { return {}; } }
  return b;
}
function routeOf(req) {
  const q = (req && req.query) || {};
  if (q.r) return String(q.r);
  try {
    const u = new URL(req.url || '/', 'https://localhost');
    return u.searchParams.get('r') || 'health';
  } catch { return 'health'; }
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type,x-device-id,x-webhook-signature,x-signature');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }

  const route = routeOf(req);
  try {
    await ensureSecrets();
    if (route === 'health') {
      const r = await one('SELECT 1 AS ok');
      return send(res, json({ ok: !!r?.ok, service: 'da-v2', time: new Date().toISOString() }));
    }

    if (route === 'auth.send' && req.method === 'POST')
      return send(res, await authSend(bodyOf(req)));

    /* 免登录兑换码：外部 agent 拿码直接换次数，不带 token。
       刻意放在 requireUser 之前 —— 它本来就不需要登录。 */
    if (route === 'code.redeem' && req.method === 'POST') {
      const body = bodyOf(req) || {};
      return send(res, await redeemCode(body.code || body.c));
    }

    if (route === 'auth.verify' && req.method === 'POST')
      return send(res, await authVerify(bodyOf(req)));

    if (route === 'auth.me') {
      const u = await requireUser(req);
      return u
        ? send(res, json({ ok: true, user: { id: u.id, phone: u.phone, email: u.email } }))
        : send(res, bad('登录已过期', 401, 'UNAUTHENTICATED'));
    }

    if (route === 'auth.refresh' && req.method === 'POST') {
      const body = bodyOf(req);
      const p = verifyJwt(body.refreshToken || bearer(req), 'refresh');
      if (!p?.sub) return send(res, bad('刷新凭证无效', 401, 'BAD_REFRESH'));
      const u = await one('SELECT id, phone, email, status FROM da_users WHERE id=$1', [p.sub]);
      if (!u) return send(res, bad('账号不存在', 404, 'NO_USER'));
      return send(res, json({ ok: true, ...sessionFor(u) }));
    }

    if (route === 'auth.exchange' && req.method === 'POST')
      return send(res, await exchangeLegacy(req));

    if (route === 'account.bind-email' && req.method === 'POST') {
      const user = await requireUser(req);
      if (!user) return send(res, bad('请先登录', 401, 'UNAUTHENTICATED'));
      return send(res, await bindEmail(user, (bodyOf(req) || {}).email));
    }

    if (route === 'account.profile' && req.method === 'POST') {
      const user = await requireUser(req);
      if (!user) return send(res, bad('请先登录', 401, 'UNAUTHENTICATED'));
      return send(res, await updateProfile(user, bodyOf(req) || {}));
    }

    if (route === 'auth.logout' && req.method === 'POST')
      return send(res, json({ ok: true }));

    if (route === 'data.rpc' && req.method === 'POST') {
      const body = bodyOf(req);
      const name = String(body.name || '');
      if (!/^da_[A-Za-z0-9_]+$/.test(name)) return send(res, bad('非法接口名', 400, 'BAD_RPC'));
      const user = await requireUser(req);
      if (!user && !['da_pay_config_get'].includes(name))
        return send(res, bad('请先登录', 401, 'UNAUTHENTICATED'));
      const data = await callRpc(name, body.args || {}, user);
      return send(res, json({ data, error: null }));
    }

    if (route === 'data.table' && req.method === 'POST') {
      const body = bodyOf(req);
      const user = await requireUser(req);
      /* 未登录一律拒绝：以前是继续往下查，where() 又不加归属条件，
         结果任何人不带 token 就能读到所有用户的传讯记录与角色档案。 */
      if (!user) return send(res, bad('请先登录', 401, 'UNAUTHENTICATED'));
      const data = await tableQuery(body, user);
      return send(res, json({ data, error: null }));
    }

    /* 一次性引导通道（迁移完成后从代码移除）：
       用一次性令牌执行建表/写入/查询，避免任何时刻暴露给外部。 */
    if (route === 'ops.bootstrap' && req.method === 'POST') {
      /* 需要运维令牌（OPS_TOKEN，仅存于服务端密钥与本地私密文件，仓库内没有） */
      const token = String((req.headers && req.headers['x-ops-token']) || (req.query && req.query.token) || '');
      if (!env('OPS_TOKEN') || token !== env('OPS_TOKEN'))
        return send(res, bad('令牌无效', 403, 'FORBIDDEN'));
      const body = bodyOf(req);
      const stmts = Array.isArray(body.sql) ? body.sql : [String(body.sql || '')];
      const done = [];
      for (const s of stmts) {
        const t = String(s || '').trim();
        if (!t) continue;
        /* 只拦破坏性语句；ALTER TABLE ... ADD COLUMN 是安全的补字段 */
        const destructive = /\btruncate\b/i.test(t) ||
          (/\bdrop\b/i.test(t) && !/^\s*drop\s+index\b/i.test(t)) ||
          (/\balter\b/i.test(t) && !/^\s*alter\s+table\b[\s\S]*(add\s+column|add\s+constraint)/i.test(t));
        if (destructive)
          return send(res, bad('引导通道不允许该语句', 400, 'BLOCKED'));
        try {
          const r = await sql(t, body.params || []);
          done.push({ ok: true, rows: (r.rows || []).length, sample: (r.rows || []).slice(0, 5) });
        } catch (e) {
          return send(res, json({ ok: false, error: String(e.message || e).slice(0, 400), done }, 400));
        }
      }
      return send(res, json({ ok: true, done }));
    }

    if (route === 'ops.status') {
      const token = (req.query && req.query.token) || (req.headers && req.headers['x-ops-token']) || '';
      if (!env('OPS_TOKEN') || token !== env('OPS_TOKEN')) return send(res, bad('无权查看', 403, 'FORBIDDEN'));
      const u = await one('SELECT count(*)::int AS users FROM da_users');
      const q = await one('SELECT coalesce(sum(free_left),0)::int AS free, coalesce(sum(paid_left),0)::int AS paid FROM da_quota');
      const errs = await many("SELECT event,detail,created_at FROM da_audit_logs WHERE level='error' ORDER BY created_at DESC LIMIT 10");
      return send(res, json({ ok: true, users: u?.users || 0, quota: q, recent_errors: errs }));
    }

    if (route === 'llm.models') {
      const list = env('LLM_MODELS', 'deepseek-chat').split(',').map(id => ({
        id: id.trim(), name: id.trim(), disabled: false
      })).filter(m => m.id);
      return send(res, json(list));
    }

    if (route === 'llm.chat' && req.method === 'POST') {
      const body = bodyOf(req);
      /* 与站内 /api/relay 用同一套通道配置（DeepSeek 或 Vercel AI Gateway） */
      const ch = CORE.channel();
      if (!ch) return send(res, bad('模型通道未配置', 503, 'LLM_UNAVAILABLE'));
      const upstream = await fetch('https://' + ch.host + ch.path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + ch.key, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: body.model || ch.model,
          messages: body.messages || [],
          stream: !!body.stream,
          temperature: body.temperature,
          max_tokens: body.max_tokens
        })
      });
      if (!upstream.ok) {
        const t = await upstream.text();
        await audit('llm_error', { status: upstream.status, message: t.slice(0, 200) }, 'error');
        return send(res, bad('模型暂时不可用', 502, 'LLM_UPSTREAM'));
      }
      if (body.stream) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        if (upstream.body) {
          const reader = upstream.body.getReader();
          for (;;) {
            const x = await reader.read();
            if (x.done) break;
            res.write(Buffer.from(x.value));
          }
        }
        res.end();
        return;
      }
      const j = await upstream.json();
      return send(res, json(j));
    }

    return send(res, bad('未知路由：' + route, 404, 'NOT_FOUND'));
  } catch (e) {
    console.error('da-v2 error', route, e);
    try { await audit('api_error', { route, message: String(e?.message || e).slice(0, 500) }, 'error'); } catch {}
    return send(res, bad(String(e?.message || e).slice(0, 300), 500, 'SERVER_ERROR'));
  }
}

module.exports = handler;
module.exports.config = { maxDuration: 60 };
