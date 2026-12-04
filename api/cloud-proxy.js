/* 云服务同源代理（单段入口）
   ------------------------------------------------------------------
   WorkBuddy 云服务只放行它自己的域名：浏览器从别的域名直接跨域调用会拿到
   403 access_denied。这个函数站在服务端转发，请求由我们指定 Origin，因此
   云服务会放行；浏览器这边又是同源调用，没有 CORS 问题。

   路由：/api/cloud-proxy?path=<上游路径>
   由 vercel.json 的 rewrite 把 /api/cloud/<path> 转成这个形式。
   目标域名写死在代码里，不接受任何外部传入的目标，避免变成开放代理。 */

import https from 'node:https';

const UPSTREAM = 'hall-of-constellations.app.workbuddy.host';
const ALLOWED_ORIGIN = 'https://' + UPSTREAM;

const HOP_BY_HOP = [
  'host', 'origin', 'referer', 'cookie', 'connection', 'keep-alive',
  'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding',
  'x-forwarded-host', 'x-forwarded-proto'
];

function readPath(q) {
  let p = q && q.path;
  if (Array.isArray(p)) p = p.join('/');
  p = String(p || '');
  try { p = decodeURIComponent(p); } catch (e) { /* 原样用 */ }
  return p.replace(/^\/+/, '');
}

function requestUpstream(target, method, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: UPSTREAM,
      port: 443,
      path: target.pathname + target.search,
      method,
      family: 4,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 502,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    if (body && method !== 'GET' && method !== 'HEAD') req.write(body);
    req.end();
  });
}

export default async function handler(req, res) {
  const path = readPath(req.query);
  if (!path) { res.status(400).json({ error: 'missing path' }); return; }

  const src = new URL(req.url, 'http://internal');
  const target = new URL('/' + path, 'https://' + UPSTREAM);
  const query = new URLSearchParams(src.search);
  query.delete('path');
  const qs = query.toString();
  target.search = qs ? '?' + qs : '';

  const headers = {};
  for (const k of Object.keys(req.headers || {})) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.indexOf(lk) >= 0) continue;
    headers[k] = req.headers[k];
  }
  headers.origin = ALLOWED_ORIGIN;
  headers['x-forwarded-host'] = UPSTREAM;
  headers.accept = '*/*';

  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (typeof req.body === 'string') body = req.body;
    else if (req.body && typeof req.body === 'object') body = JSON.stringify(req.body);
    if (body) headers['content-length'] = Buffer.byteLength(body);
  }

  /* 读请求可以重试；写请求（尤其是发验证码）绝不重试，避免重复发码。 */
  const safeMethod = req.method === 'GET' || req.method === 'HEAD';
  const maxTries = safeMethod ? 2 : 1;
  const timeoutMs = safeMethod ? 9000 : 12000;
  let upstream = null;
  let lastErr = null;

  for (let i = 0; i < maxTries; i++) {
    try {
      upstream = await requestUpstream(target, req.method, headers, body, timeoutMs);
      lastErr = null;
      if (upstream.status >= 500 && i < maxTries - 1) {
        lastErr = new Error('upstream ' + upstream.status);
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      break;
    } catch (e) {
      lastErr = e;
      if (i < maxTries - 1) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  if (!upstream) {
    res.status(502).json({
      error: 'proxy_failed',
      detail: String(lastErr && lastErr.message || lastErr).slice(0, 200)
    });
    return;
  }

  const passthrough = [
    'content-type', 'cache-control', 'access-control-allow-origin',
    'access-control-allow-credentials', 'access-control-allow-headers',
    'access-control-allow-methods', 'vary', 'location', 'retry-after',
    'etag', 'last-modified', 'x-ratelimit-limit', 'x-ratelimit-remaining',
    'x-ratelimit-reset', 'x-request-id', 'x-trace-id'
  ];
  for (const k of passthrough) {
    const v = upstream.headers[k];
    if (v !== undefined) res.setHeader(k, v);
  }
  res.status(upstream.status).send(upstream.body);
}
