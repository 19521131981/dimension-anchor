/* DIMENSION ANCHOR · 新鉴权 / 数据 / 模型统一入口
   Vercel Serverless Function：/api/da-v2?r=<route>
   所有登录与用户数据流量都走这里，不再访问已停机的 WorkBuddy 实例。 */
const {
  json, bad, env, sql, one, many, bearer, verifyJwt, requireUser,
  authSend, authVerify, callRpc, tableQuery, audit, sessionFor
} = require('../lib/da-lib.js');

async function handler(req) {
  if (req.method === 'OPTIONS') return json({ ok: true }, 204);
  const url = new URL(req.url || '/', 'https://localhost');
  const route = url.searchParams.get('r') || 'health';

  try {
    if (route === 'health') {
      const r = await one('SELECT 1 AS ok');
      return json({ ok: !!r?.ok, service: 'da-v2', time: new Date().toISOString() });
    }

    if (route === 'auth.send' && req.method === 'POST')
      return authSend(await req.json());

    if (route === 'auth.verify' && req.method === 'POST')
      return authVerify(await req.json());

    if (route === 'auth.me') {
      const u = await requireUser(req);
      return u ? json({ ok: true, user: { id: u.id, phone: u.phone, email: u.email } }) : bad('登录已过期', 401, 'UNAUTHENTICATED');
    }

    if (route === 'auth.refresh' && req.method === 'POST') {
      const body = await req.json().catch(() => ({}));
      const p = verifyJwt(body.refreshToken || bearer(req), 'refresh');
      if (!p?.sub) return bad('刷新凭证无效', 401, 'BAD_REFRESH');
      const u = await one('SELECT id, phone, email, status FROM da_users WHERE id=$1', [p.sub]);
      if (!u) return bad('账号不存在', 404, 'NO_USER');
      return json({ ok: true, ...sessionFor(u) });
    }

    if (route === 'auth.logout' && req.method === 'POST') {
      return json({ ok: true });
    }

    if (route === 'data.rpc' && req.method === 'POST') {
      const body = await req.json();
      const name = String(body.name || '');
      if (!/^da_[A-Za-z0-9_]+$/.test(name)) return bad('非法接口名', 400, 'BAD_RPC');
      const user = await requireUser(req);
      if (!user && !['da_pay_config_get'].includes(name)) return bad('请先登录', 401, 'UNAUTHENTICATED');
      const data = await callRpc(name, body.args || {}, user);
      return json({ data, error: null });
    }

    if (route === 'data.table' && req.method === 'POST') {
      const body = await req.json();
      const user = await requireUser(req);
      const data = await tableQuery(body, user);
      return json({ data, error: null });
    }

    if (route === 'ops.status') {
      const token = url.searchParams.get('token') || req.headers.get('x-ops-token') || '';
      if (!env('OPS_TOKEN') || token !== env('OPS_TOKEN')) return bad('无权查看', 403, 'FORBIDDEN');
      const u = await one('SELECT count(*)::int AS users FROM da_users');
      const q = await one('SELECT coalesce(sum(free_left),0)::int AS free, coalesce(sum(paid_left),0)::int AS paid FROM da_quota');
      const errs = await many("SELECT event,detail,created_at FROM da_audit_logs WHERE level='error' ORDER BY created_at DESC LIMIT 10");
      return json({ ok: true, users: u?.users || 0, quota: q, recent_errors: errs });
    }

    if (route === 'llm.models') {
      const list = env('LLM_MODELS', 'deepseek-chat').split(',').map(id => ({
        id: id.trim(), name: id.trim(), disabled: false
      })).filter(m => m.id);
      return json(list);
    }

    if (route === 'llm.chat' && req.method === 'POST') {
      const body = await req.json();
      const key = env('DEEPSEEK_API_KEY');
      if (!key) return bad('模型通道未配置', 503, 'LLM_UNAVAILABLE');
      const upstream = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: body.model || env('DEEPSEEK_MODEL', 'deepseek-chat'),
          messages: body.messages || [],
          stream: !!body.stream,
          temperature: body.temperature,
          max_tokens: body.max_tokens,
          response_format: body.response_format
        })
      });
      if (!upstream.ok) {
        const t = await upstream.text();
        await audit('llm_error', { status: upstream.status, message: t.slice(0, 200) }, 'error');
        return bad('模型暂时不可用', 502, 'LLM_UPSTREAM');
      }
      if (body.stream) {
        return new Response(upstream.body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }
        });
      }
      return json(await upstream.json());
    }

    return bad('未知路由：' + route, 404, 'NOT_FOUND');
  } catch (e) {
    console.error('da-v2 error', route, e);
    await audit('api_error', { route, message: String(e?.message || e).slice(0, 500) }, 'error').catch(() => {});
    return bad(String(e?.message || e).slice(0, 300), 500, 'SERVER_ERROR');
  }
}

module.exports = handler;
