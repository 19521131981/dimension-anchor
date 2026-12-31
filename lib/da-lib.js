/* DIMENSION ANCHOR · 新后端公共库（Vercel Serverless）
   零第三方依赖：Neon/Supabase HTTP SQL + node:crypto。
   只负责登录、鉴权、用户数据；不读写已停机的 WorkBuddy 实例。 */
const crypto = require('node:crypto');

/* 返回值与运行时解耦：Node 运行时由调用方 res.status().json() 输出 */
const json = (body, status = 200, extra = {}) => ({ status, body, extra });

const bad = (message, status = 400, code = '') =>
  json({ ok: false, error: code || 'BAD_REQUEST', message }, status);

function env(name, fallback = '') {
  return String(process.env[name] ?? fallback).trim();
}

/* ── Neon / Supabase HTTP SQL ─────────────────────────────────── */
function dbConfigs() {
  /* 兼容 Vercel/Neon 的多种注入命名。
     Neon 的 HTTP SQL 端点在不同部署形态下主机名与认证方式不同：
       - 直连主机 ep-xxx.<region>.aws.neon.tech
       - 带计算段 ep-xxx.c-12.<region>.aws.neon.tech
       - pooler 主机 ep-xxx-pooler.<region>.aws.neon.tech（需 Neon-Connection-String 头）
     这里对每个来源枚举多种主机与两种认证方式，逐个尝试。 */
  const sources = [];
  const named = ['DATABASE_URL_UNPOOLED', 'DATABASE_URL', 'POSTGRES_URL_UNPOOLED', 'POSTGRES_URL'];
  for (const k of named) { const v = env(k); if (v) sources.push({ name: k, raw: v }); }
  if (!sources.length && env('PGHOST') && env('PGUSER')) {
    const raw = 'postgresql://' + encodeURIComponent(env('PGUSER')) + ':' + encodeURIComponent(env('PGPASSWORD')) +
      '@' + env('PGHOST') + ':' + (env('PGPORT') || '5432') + '/' + env('PGDATABASE');
    sources.push({ name: 'PGHOST/PGUSER/PGPASSWORD', raw });
  }
  if (!sources.length) throw new Error('缺少 DATABASE_URL（新库连接串未配置）');

  const out = [];
  for (const src of sources) {
    let u;
    try { u = new URL(src.raw); } catch { continue; }
    const user = u.username, pass = u.password;
    const basic = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
    const hosts = [];
    const noPool = u.hostname.replace('-pooler', '');
    const noCompute = noPool.replace(/\.c-\d+\./, '.');
    for (const h of [noCompute, noPool, u.hostname]) {
      if (h && hosts.indexOf(h) < 0) hosts.push(h);
    }
    for (const h of hosts) {
      const endpoint = 'https://' + h + '/sql';
      out.push({
        endpoint,
        headers: { authorization: basic, 'content-type': 'application/json', 'neon-connection-string': src.raw },
        diag: src.name + ' host=' + h + ' auth=basic+cs user=' + user + ' passLen=' + pass.length
      });
      out.push({
        endpoint,
        headers: { authorization: basic, 'content-type': 'application/json' },
        diag: src.name + ' host=' + h + ' auth=basic user=' + user + ' passLen=' + pass.length
      });
      out.push({
        endpoint,
        headers: { 'content-type': 'application/json', 'neon-connection-string': src.raw },
        diag: src.name + ' host=' + h + ' auth=cs-only user=' + user + ' passLen=' + pass.length
      });
    }
  }
  if (!out.length) throw new Error('DATABASE_URL 格式无法解析');
  return out;
}

async function sql(query, params = []) {
  const configs = dbConfigs();
  let lastErr = null;
  for (const cfg of configs) {
    try {
      const res = await fetch(cfg.endpoint, {
        method: 'POST',
        headers: cfg.headers,
        body: JSON.stringify({ query, params })
      });
      const text = await res.text();
      if (!res.ok) { lastErr = new Error('DB_' + res.status + ' [' + cfg.diag + ']: ' + text.slice(0, 200) + ' | SQL: ' + String(query).slice(0, 400)); continue; }
      let out;
      try { out = JSON.parse(text); } catch { throw new Error('DB_BAD_JSON: ' + text.slice(0, 200)); }
      if (out.error || (out.message && !out.rows)) throw new Error('DB_ERROR: ' + JSON.stringify(out).slice(0, 300));
      return out;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('DB_UNREACHABLE');
}
const one = async (q, p = []) => (await sql(q, p)).rows?.[0] || null;
const many = async (q, p = []) => (await sql(q, p)).rows || [];

/* ── 密钥：优先取环境变量，其次取新库 da_config 里的 secret:* ── */
/* 所有可在线调整的密钥都从库里读，改配置不用进 Vercel 控制台 */
const SECRET_KEYS = [
  'JWT_SECRET', 'WEBHOOK_SECRET', 'OPS_TOKEN', 'CRON_SECRET',
  'LEGACY_PUBLISHABLE_KEY', 'LEGACY_ENDPOINT',
  'SMS_PROVIDER', 'EMAIL_PROVIDER', 'RESEND_API_KEY', 'EMAIL_FROM',
  'ALI_ACCESS_KEY_ID', 'ALI_ACCESS_KEY_SECRET',
  'BACKUP_WEBHOOK_URL', 'BACKUP_WEBHOOK_TOKEN'
];
let secretsReady = false;
async function ensureSecrets() {
  /* 只有四个密钥都拿到了才认为就绪；否则下次请求继续尝试，
     避免首次请求时表还没建/密钥还没写入导致永久缺失。 */
  if (secretsReady) return;
  try {
    const rows = (await sql("SELECT key, value FROM da_config WHERE key LIKE 'secret:%'")).rows || [];
    for (const r of rows) {
      const k = String(r.key || '').replace('secret:', '');
      if (!env(k) && r.value) process.env[k] = String(r.value);
    }
  } catch (e) { /* 表还没建时忽略 */ }
  secretsReady = SECRET_KEYS.every(k => !!env(k));
}

/* ── 规范化 ───────────────────────────────────────────────────── */
function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('0086')) d = d.slice(4);
  if (d.length === 13 && d.startsWith('86')) return '+86 ' + d.slice(2);
  if (d.length === 11 && d.startsWith('1')) return '+86 ' + d;
  return '+' + d;
}
function normCode(v) {
  let c = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.startsWith('DA')) c = c.slice(2);
  return c.slice(0, 6);
}
function normEmail(v) { return String(v || '').trim().toLowerCase(); }
function validPhone(p) { return /^\+86 1\d{10}$/.test(p || ''); }
function validEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || ''); }

/* ── JWT（HS256，无依赖） ─────────────────────────────────────── */
function b64u(buf) { return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'); }
function unb64u(s) { return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
function jwtSecret() {
  const s = env('JWT_SECRET');
  if (!s) throw new Error('缺少 JWT_SECRET');
  return s;
}
function signJwt(payload, ttlSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const sig = b64u(crypto.createHmac('sha256', jwtSecret()).update(head + '.' + body).digest());
  return head + '.' + body + '.' + sig;
}
function verifyJwt(token, type = 'access') {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const want = b64u(crypto.createHmac('sha256', jwtSecret()).update(parts[0] + '.' + parts[1]).digest());
    const a = Buffer.from(parts[2]), b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const p = JSON.parse(unb64u(parts[1]).toString('utf8'));
    if (!p.exp || p.exp < Math.floor(Date.now() / 1000)) return null;
    if (type === 'refresh' && p.typ !== 'refresh') return null;
    if (type === 'access' && p.typ === 'refresh') return null;
    return p;
  } catch { return null; }
}
function bearer(req) {
  const h = (req && req.headers && (req.headers.authorization || req.headers.Authorization)) || '';
  return String(h).startsWith('Bearer ') ? String(h).slice(7) : '';
}
async function requireUser(req) {
  const p = verifyJwt(bearer(req));
  if (p && p.sub) return one('SELECT id, phone, email, status FROM da_users WHERE id=$1', [p.sub]);
  return null;
}

/* 旧 WorkBuddy 会话 → 新会话：存量用户第一次打开页面时自动换取新 JWT，无需重新收验证码。
   换取成功后前端只持新 JWT，之后的数据读取全部走新库，不再依赖旧实例。 */
async function exchangeLegacy(req) {
  const tok = bearer(req);
  if (!tok) return bad('缺少登录凭证', 401, 'NO_TOKEN');
  const p = verifyJwt(tok);
  if (p && p.sub) {
    const u = await one('SELECT id, phone, email, status FROM da_users WHERE id=$1', [p.sub]);
    if (u) return json({ ok: true, ...sessionFor(u) });
  }
  /* 走旧实例的 /user/me 认一次身份 */
  const pk = env('LEGACY_PUBLISHABLE_KEY');
  const ep = env('LEGACY_ENDPOINT', 'https://hall-of-constellations.app.workbuddy.host');
  if (!pk) return bad('未配置旧通道标识，无法换发', 400, 'LEGACY_NOT_CONFIGURED');
  const res = await fetch(ep + '/.cloud/auth/v1/user/me', {
    headers: { authorization: 'Bearer ' + tok, 'x-wb-webapp-access-key': pk }
  });
  if (!res.ok) return bad('旧会话无效', 401, 'BAD_LEGACY_TOKEN');
  const j = await res.json().catch(() => ({}));
  const sub = String(j.sub || j.id || '');
  if (!sub) return bad('旧会话无法识别身份', 401, 'NO_SUB');
  let u = await one('SELECT id, phone, email, status FROM da_users WHERE id=$1', [sub]);
  if (!u) {
    await sql('INSERT INTO da_users(id,status) VALUES($1,$2) ON CONFLICT (id) DO NOTHING', [sub, 'system']);
    u = await one('SELECT id, phone, email, status FROM da_users WHERE id=$1', [sub]);
  }
  await audit('legacy_session_exchange', { uid: sub });
  return json({ ok: true, ...sessionFor(u) });
}

/* ── 验证码 ───────────────────────────────────────────────────── */
function otpCode() { return String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }
function otpHash(code, challengeId) {
  return crypto.createHmac('sha256', env('OTP_SECRET', env('JWT_SECRET', 'da-otp')))
    .update(challengeId + ':' + code).digest('hex');
}
function newId() { return crypto.randomBytes(18).toString('base64url'); }

async function tencentSms(phone, code) {
  const sid = env('TENCENT_SMS_SECRET_ID'), key = env('TENCENT_SMS_SECRET_KEY');
  const app = env('TENCENT_SMS_SDK_APP_ID'), tpl = env('TENCENT_SMS_TEMPLATE_ID');
  const sign = env('TENCENT_SMS_SIGN_NAME', '维度锚点');
  const region = env('TENCENT_SMS_REGION', 'ap-guangzhou');
  if (!sid || !key || !app || !tpl) throw new Error('短信服务未配置');
  const service = 'sms', host = 'sms.tencentcloudapi.com', version = '2019-08-23', action = 'SendSms';
  const now = Math.floor(Date.now() / 1000), date = new Date(now * 1000).toISOString().slice(0, 10);
  const payload = JSON.stringify({
    PhoneNumberSet: [phone.replace('+86 ', '')], SmsSdkAppId: app, SignName: sign,
    TemplateId: tpl, TemplateParamSet: [code]
  });
  const h = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
  const canonical = 'POST\n' + version + '\n' + region + '\n' + service + '\n' + 'tc3_request\n' + date + '\n' + h(payload);
  const scope = date + '/' + service + '/tc3_request';
  const auth = 'TC3-HMAC-SHA256 Credential=' + sid + '/' + scope +
    ', SignedHeaders=content-type;host, Signature=' +
    Buffer.from(hmac(hmac(hmac(hmac(('TC3' + key), date), region), service), 'tc3_request'), canonical).toString('hex');
  const res = await fetch('https://' + host, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json', host, 'x-tc-action': action, 'x-tc-timestamp': String(now), 'x-tc-version': version, 'x-tc-region': region },
    body: payload
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.Response?.Error) throw new Error('短信发送失败: ' + (out.Response?.Error?.Message || res.status));
}

async function resendEmail(to, code) {
  const key = env('RESEND_API_KEY'), from = env('EMAIL_FROM');
  if (!key || !from) throw new Error('邮件服务未配置');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ from, to, subject: '维度锚点 · 登录验证码', text: '你的验证码是 ' + code + '，10 分钟内有效。' })
  });
  if (!res.ok) throw new Error('邮件发送失败: ' + res.status);
}

/* 服务端直连旧通道发短信：浏览器会被 Origin 白名单拦，服务端不会。
   用于「还没有腾讯云短信资质」时的过渡，验证码仍由 WorkBuddy 代发。 */
async function legacySendCode(channel, target) {
  const ep = env('LEGACY_ENDPOINT', 'https://hall-of-constellations.app.workbuddy.host');
  const pk = env('LEGACY_PUBLISHABLE_KEY');
  if (!pk) throw new Error('短信服务未配置');
  const body = channel === 'phone'
    ? { phone_number: target, target: 'ANY' }
    : { email: target, usage: 'SIGNUP', target: 'USER' };
  const res = await fetch(ep + '/.cloud/auth/v1/verification', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wb-webapp-access-key': pk },
    body: JSON.stringify(body)
  });
  const t = await res.text();
  if (!res.ok) throw new Error('旧通道发码失败: ' + t.slice(0, 160));
  let j = null; try { j = JSON.parse(t); } catch {}
  const id = j && (j.verification_id || j.verificationId);
  if (!id) throw new Error('旧通道未返回验证 ID');
  return { extId: String(id), isExistingUser: !!(j && j.is_user) };
}

async function legacyVerifyCode(extId, token) {
  const ep = env('LEGACY_ENDPOINT', 'https://hall-of-constellations.app.workbuddy.host');
  const pk = env('LEGACY_PUBLISHABLE_KEY');
  if (!pk) throw new Error('旧通道未配置');
  const res = await fetch(ep + '/.cloud/auth/v1/verification/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wb-webapp-access-key': pk },
    body: JSON.stringify({ verification_id: extId, verification_code: token })
  });
  const t = await res.text();
  if (!res.ok) throw new Error('验证码不正确或已过期');
  return true;
}

/* ── 阿里云「短信认证 PNVS」通道（个人实名即可开通，免签名免模板） ──
   官方：个人开发者无需营业执照、无需申请签名或模板，系统赠送签名与标准验证码模板，发送失败不计费。
   接口：DYPNSAPI 2017-05-25
     SendSmsVerifyCode  发送验证码（TemplateParam 里带我们自己的 code）
     CheckSmsVerifyCode 校验验证码（备用路径，用返回的 RequestId）           */
function encodeRfc3986(s) {
  return encodeURIComponent(String(s))
    .replace(/!/g, '%21').replace(/'/g, '%27').replace(/\(/g, '%28')
    .replace(/\)/g, '%29').replace(/\*/g, '%2A');
}
function aliyunSign(params, secret) {
  const canonical = Object.keys(params)
    .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map(k => encodeRfc3986(k) + '=' + encodeRfc3986(params[k]))
    .join('&');
  const stringToSign = 'GET&%2F&' + encodeRfc3986(canonical);
  const signature = crypto.createHmac('sha1', secret + '&').update(stringToSign, 'utf8').digest('base64');
  return { canonical, stringToSign, signature };
}
async function aliyunRpc(action, params) {
  const ak = env('ALI_ACCESS_KEY_ID'), sk = env('ALI_ACCESS_KEY_SECRET');
  if (!ak || !sk) throw new Error('未配置阿里云 AccessKey');
  const all = {
    AccessKeyId: ak, Action: action, Format: 'JSON', SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomBytes(16).toString('hex'),
    SignatureVersion: '1.0',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: '2017-05-25', RegionId: env('ALI_REGION', 'cn-hangzhou'),
    ...params
  };
  const { canonical, signature } = aliyunSign(all, sk);
  const qs = Object.keys(all).sort()
    .map(k => encodeRfc3986(k) + '=' + encodeRfc3986(all[k])).join('&') + '&Signature=' + encodeRfc3986(signature);
  const res = await fetch('https://dypnsapi.aliyuncs.com/?' + qs);
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j || (j.Code && j.Code !== 'OK')) {
    throw new Error('阿里云短信认证失败: ' + (j && (j.Message || j.Code) || ('HTTP ' + res.status)));
  }
  return j;
}
async function aliyunSms(target, code) {
  /* TemplateParam 带我们自己的验证码：这样校验仍走我们自己的哈希表，不依赖平台回执 */
  const param = JSON.stringify({ code: code, minute: String(env('OTP_MINUTES', '10')) });
  const r = await aliyunRpc('SendSmsVerifyCode', {
    PhoneNumber: String(target).replace(/\s+/g, ''),
    TemplateParam: param
  });
  return { extId: String(r.RequestId || '') };
}
async function aliyunVerify(extId, phone, code) {
  const r = await aliyunRpc('CheckSmsVerifyCode', {
    PhoneNumber: String(phone).replace(/\s+/g, ''),
    Code: String(code),
    RequestId: extId
  });
  return !!(r && r.Code === 'OK');
}

/* 通用 HTTP 短信通道：任何第三方短信平台都能插进来，只要给我接口信息。
   需要的环境变量：
     SMS_PROVIDER=http
     SMS_HTTP_URL      发送接口地址
     SMS_HTTP_METHOD  POST（默认）/ GET
     SMS_HTTP_HEADERS 请求头 JSON（可含 Authorization / token）
     SMS_HTTP_BODY    请求体模板，{{code}} 会被替换成验证码，{{target}} 会被替换成号码
     SMS_HTTP_JSON    是否把请求体当 JSON 发送（true/false，默认 true）
     SMS_HTTP_SUCCESS 响应中表示成功的字段名（可选），例如 "code"；留空表示 HTTP 2xx 即成功
*/
async function httpSms(target, code) {
  const url = env('SMS_HTTP_URL');
  if (!url) throw new Error('未配置 SMS_HTTP_URL');
  const method = (env('SMS_HTTP_METHOD', 'POST') || 'POST').toUpperCase();
  const headers = { 'content-type': 'application/json' };
  try {
    const h = JSON.parse(env('SMS_HTTP_HEADERS', '{}') || '{}');
    Object.keys(h).forEach(k => { headers[k] = String(h[k]); });
  } catch (e) { throw new Error('SMS_HTTP_HEADERS 不是合法 JSON'); }
  const bodyTpl = env('SMS_HTTP_BODY', '{"mobile":"{{target}}","code":"{{code}}"}');
  const body = String(bodyTpl)
    .replace(/\{\{code\}\}/g, code)
    .replace(/\{\{target\}\}/g, target)
    .replace(/\{\{timestamp\}\}/g, String(Date.now()));
  const init = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = env('SMS_HTTP_JSON', 'true') === 'false' ? body : body;
    if (env('SMS_HTTP_JSON', 'true') === 'false') headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error('短信通道返回 HTTP ' + res.status + '：' + text.slice(0, 120));
  const field = env('SMS_HTTP_SUCCESS');
  if (field) {
    let j = null; try { j = JSON.parse(text); } catch {}
    const v = j && j[field];
    const ok = (v === 0 || v === '0' || v === true || v === 'success' || v === 'ok' || v === 200);
    if (!ok) throw new Error('短信通道返回失败：' + text.slice(0, 120));
  }
  return {};
}

async function deliverCode(channel, target, code) {
  const provider = env(channel === 'phone' ? 'SMS_PROVIDER' : 'EMAIL_PROVIDER', 'tencent');
  if (provider === 'mock') {
    if (env('ALLOW_MOCK_OTP') !== 'true') throw new Error('测试通道未开放');
    return { mockCode: code };
  }
  if (channel === 'phone') {
    if (provider === 'http') await httpSms(target, code);
    else if (provider === 'alipnvs') await aliyunSms(target, code);
    else await tencentSms(target, code);
  } else await resendEmail(target, code);
  return {};
}

async function audit(event, detail = {}, level = 'info') {
  try {
    await sql('INSERT INTO da_audit_logs(level,event,detail) VALUES($1,$2,$3::jsonb)', [level, event, JSON.stringify(detail)]);
  } catch (e) { console.error('audit failed', e.message); }
}

/* ── 用户与编码 ───────────────────────────────────────────────── */
async function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 12; i++) {
    let c = '';
    for (let j = 0; j < 6; j++) c += alphabet[crypto.randomInt(alphabet.length)];
    const exists = await one('SELECT 1 FROM da_user_codes WHERE code=$1', [c]);
    if (!exists) return c;
  }
  throw new Error('编码生成失败');
}

async function ensureUser(channel, target) {
  const col = channel === 'phone' ? 'phone' : 'email';
  let u = await one('SELECT id, phone, email, status FROM da_users WHERE ' + col + '=$1', [target]);
  if (!u) {
    const id = 'da_' + crypto.randomBytes(12).toString('hex');
    await sql('INSERT INTO da_users(id,phone,email,status,created_at) VALUES($1,$2,$3,$4,now()) ON CONFLICT DO NOTHING',
      [id, channel === 'phone' ? target : null, channel === 'email' ? target : null, 'active']);
    u = await one('SELECT id, phone, email, status FROM da_users WHERE id=$1', [id]);
  }
  const code = await one('SELECT code FROM da_user_codes WHERE owner_id=$1', [u.id]);
  if (!code) {
    const c = await makeCode();
    await sql('INSERT INTO da_user_codes(owner_id,code) VALUES($1,$2) ON CONFLICT (owner_id) DO NOTHING', [u.id, c]);
  }
  await sql('INSERT INTO da_quota(owner_id,free_left,paid_left,chat_count) VALUES($1,1,0,0) ON CONFLICT (owner_id) DO NOTHING', [u.id]);
  return { ...u, status: u.status || 'active' };
}

function sessionFor(u) {
  /* access 短、refresh 长：前端静默续期，用户 90 天内完全不会碰到短信 */
  const accessTtl = Number(env('SESSION_ACCESS_TTL', '3600')) || 3600;
  const refreshTtl = Number(env('SESSION_REFRESH_TTL', String(90 * 86400))) || 90 * 86400;
  const access = signJwt({ sub: u.id, typ: 'access', phone: u.phone || '', email: u.email || '' }, accessTtl);
  const refresh = signJwt({ sub: u.id, typ: 'refresh' }, refreshTtl);
  return {
    access_token: access, refresh_token: refresh, expires_in: accessTtl,
    sub: u.id, phone_number: u.phone || '', email: u.email || '',
    is_anonymous: false, name: u.phone ? u.phone.replace(/(\d{3})\d{4}(\d{4})/, '$1****$2') : (u.email || '').split('@')[0],
    avatar_url: '', user_metadata: {}
  };
}

async function authSend(body) {
  const channel = body.channel === 'email' ? 'email' : 'phone';
  let target = channel === 'phone' ? normPhone(body.target || body.phone) : normEmail(body.target || body.email);
  if ((channel === 'phone' && !validPhone(target)) || (channel === 'email' && !validEmail(target)))
    return bad('号码或邮箱格式不对', 400, 'INVALID_TARGET');
  const recent = await one('SELECT created_at FROM da_otp WHERE channel=$1 AND target=$2 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1', [channel, target]);
  if (recent && Date.now() - new Date(recent.created_at).getTime() < 60000)
    return bad('发送太频繁，请一分钟后再试', 429, 'RATE_LIMITED');
  const code = otpCode();
  const id = newId();
  await sql('INSERT INTO da_otp(challenge_id,channel,target,code_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval \'10 minutes\')',
    [id, channel, target, otpHash(code, id)]);
  let delivered = {}, extId = null, existing = false;
  try {
    delivered = await deliverCode(channel, target, code);
  } catch (e) {
    /* 没有自己的短信服务商 → 走旧通道代发（服务端直连） */
    if (channel === 'phone' || channel === 'email') {
      try {
        const br = await legacySendCode(channel, target);
        extId = br.extId; existing = br.isExistingUser;
      } catch (e2) {
        await sql('DELETE FROM da_otp WHERE challenge_id=$1', [id]);
        return bad((e2 && e2.message) || '验证码发送失败', 502, 'DELIVERY_FAILED');
      }
    } else {
      await sql('DELETE FROM da_otp WHERE challenge_id=$1', [id]);
      return bad(e.message || '验证码发送失败', 502, 'DELIVERY_FAILED');
    }
  }
  if (extId) {
    await sql('UPDATE da_otp SET ext_id=$1, code_hash=$2 WHERE challenge_id=$3', [extId, 'ext', id]);
  }
  const exists = await one('SELECT id FROM da_users WHERE ' + (channel === 'phone' ? 'phone' : 'email') + '=$1', [target]);
  return json({
    ok: true, verification_id: id, is_user: !!(exists || existing), channel,
    ...(env('ALLOW_MOCK_OTP') === 'true' && delivered.mockCode ? { dev_code: delivered.mockCode } : {})
  });
}

async function authVerify(body) {
  const id = String(body.verificationId || body.verification_id || '');
  const token = String(body.token || body.verification_code || '').replace(/\D/g, '');
  if (!id || token.length < 4) return bad('验证码不完整', 400, 'INVALID_CODE');
  const row = await one('SELECT * FROM da_otp WHERE challenge_id=$1', [id]);
  if (!row || row.consumed_at || new Date(row.expires_at).getTime() < Date.now())
    return bad('验证码已过期，请重新获取', 400, 'EXPIRED');
  if (row.ext_id) {
    try { await legacyVerifyCode(row.ext_id, token); }
    catch (e) { return bad((e && e.message) || '验证码不正确，再核对一下', 400, 'WRONG_CODE'); }
    const consumed0 = await one('UPDATE da_otp SET consumed_at=now() WHERE challenge_id=$1 AND consumed_at IS NULL RETURNING challenge_id', [id]);
    if (!consumed0) return bad('验证码已使用，请重新获取', 400, 'USED');
    const u0 = await ensureUser(row.channel, row.target);
    await sql('UPDATE da_users SET last_login=now() WHERE id=$1', [u0.id]);
    await audit('login', { uid: u0.id, channel: row.channel, via: 'legacy-bridge' });
    return json({ ok: true, ...sessionFor(u0) });
  }
  if (Number(row.attempts) >= 8 || otpHash(token, id) !== row.code_hash) {
    await sql('UPDATE da_otp SET attempts=attempts+1 WHERE challenge_id=$1', [id]);
    return bad('验证码不正确，再核对一下', 400, 'WRONG_CODE');
  }
  const consumed = await one('UPDATE da_otp SET consumed_at=now() WHERE challenge_id=$1 AND consumed_at IS NULL RETURNING challenge_id', [id]);
  if (!consumed) return bad('验证码已使用，请重新获取', 400, 'USED');
  const u = await ensureUser(row.channel, row.target);
  await sql('UPDATE da_users SET last_login=now() WHERE id=$1', [u.id]);
  await audit('login', { uid: u.id, channel: row.channel });
  return json({ ok: true, ...sessionFor(u) });
}

/* ── Webhook 资产入账 ─────────────────────────────────────────── */
function headerOf(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers).find(k => String(k).toLowerCase() === lower);
  return key ? String(headers[key] || '') : '';
}
function verifySignature(raw, headers) {
  const secret = env('WEBHOOK_SECRET');
  if (!secret) return env('ALLOW_UNSIGNED_WEBHOOK') === 'true';
  const sig = headerOf(headers, 'x-webhook-signature') ||
    headerOf(headers, 'x-signature') || headerOf(headers, 'x-workbuddy-signature');
  const hex = String(sig).replace(/^sha256=/i, '').trim();
  const want = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return hex.length === want.length && crypto.timingSafeEqual(Buffer.from(hex), Buffer.from(want));
}

async function applyPayment(payload) {
  const eventId = String(payload.event_id || payload.id || payload.order_id || '');
  if (!eventId) throw new Error('webhook 缺少 event_id');
  const phone = normPhone(payload.phone || payload.phone_number || '');
  const code = normCode(payload.code || payload.user_code || '');
  const uses = Math.max(0, Math.floor(Number(payload.uses ?? payload.times ?? 0)));
  if (!phone && !code) throw new Error('webhook 缺少手机号或用户编码');
  if (!uses) throw new Error('webhook 次数无效');
  let uid = null;
  if (phone) uid = (await one('SELECT id FROM da_users WHERE phone=$1', [phone]))?.id || null;
  if (!uid && code) uid = (await one('SELECT owner_id AS id FROM da_user_codes WHERE code=$1', [code]))?.id || null;
  if (!uid) throw new Error('找不到对应用户：' + (phone || code));

  const result = await one(`
    WITH ins AS (
      INSERT INTO da_webhook_events(event_id,payload) VALUES($1,$2::jsonb)
      ON CONFLICT (event_id) DO NOTHING RETURNING event_id
    ), upd AS (
      UPDATE da_quota SET paid_left=paid_left+$3, updated_at=now()
      WHERE owner_id=$4 AND EXISTS (SELECT 1 FROM ins) RETURNING paid_left
    )
    SELECT (SELECT count(*) FROM ins) AS inserted, (SELECT paid_left FROM upd) AS paid_left`,
    [eventId, JSON.stringify(payload), uses, uid]);
  await audit('webhook_payment', { event_id: eventId, uid, uses, inserted: Number(result?.inserted || 0) }, 'info');
  return { ok: true, duplicated: Number(result?.inserted || 0) === 0, uid, uses, paid_left: result?.paid_left ?? null };
}

async function handleWebhook(req) {
  /* Node 运行时：req.body 已被解析；Buffer 表示原始字节，其余按 JSON 规范序列化后验签 */
  let raw = '';
  let payload = {};
  const b = req && req.body;
  if (Buffer.isBuffer(b)) { raw = b.toString('utf8'); try { payload = JSON.parse(raw); } catch { payload = {}; } }
  else if (typeof b === 'string') { raw = b; try { payload = JSON.parse(b); } catch { payload = {}; } }
  else { payload = b || {}; raw = JSON.stringify(payload); }
  if (!verifySignature(raw, req && req.headers)) return bad('签名校验失败', 401, 'BAD_SIGNATURE');
  if (!payload || typeof payload !== 'object' || !Object.keys(payload).length)
    return bad('请求体不是有效 JSON', 400, 'BAD_JSON');
  try { return json(await applyPayment(payload)); }
  catch (e) { await audit('webhook_error', { message: e.message }, 'error'); return bad(e.message, 400, 'WEBHOOK_ERROR'); }
}

/* ── 免登录兑换码 ─────────────────────────────────────────────
   场景：外部 agent / 脚本拿着一个码直接换次数，不带 token、不登录。
   码存在 da_redeem_codes：指定归属账号、给几次、能换几次、什么时候过期。
   兑换是原子的（UPDATE ... WHERE used_count < max_redeems RETURNING），
   同一个码并发兑换不会多发。
   返回的余额只给归属账号的 paid_left，不泄露任何其他账号的数据。 */
async function redeemCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code || code.length > 32) return bad('请输入兑换码', 400, 'BAD_CODE');

  const r = await one(
    `UPDATE da_redeem_codes SET used_count = used_count + 1
      WHERE code = $1
        AND disabled = false
        AND (expires_at IS NULL OR expires_at > now())
        AND used_count < max_redeems
      RETURNING id, owner_id, uses, max_redeems, used_count, note`,
    [code]
  );
  if (!r) {
    /* 查一下到底是「码不存在」还是「用完了/过期了」——给调用方不同的提示 */
    const row = await one('SELECT id, used_count, max_redeems, disabled, expires_at FROM da_redeem_codes WHERE code=$1', [code]);
    if (!row) return bad('兑换码不存在', 404, 'CODE_NOT_FOUND');
    if (row.disabled) return bad('这个兑换码已被停用', 403, 'CODE_DISABLED');
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now())
      return bad('兑换码已过期', 403, 'CODE_EXPIRED');
    return bad('这个兑换码已经用过了', 409, 'CODE_USED_UP');
  }

  /* 把次数记到归属账号（付费次数优先走 paid_left，与现有发放一致） */
  await sql(
    `INSERT INTO da_quota(owner_id, free_left, paid_left, chat_count, updated_at)
     VALUES ($1, 0, $2, 0, now())
     ON CONFLICT (owner_id) DO UPDATE SET paid_left = da_quota.paid_left + $2, updated_at = now()`,
    [r.owner_id, r.uses]
  );
  const q = await one('SELECT paid_left FROM da_quota WHERE owner_id=$1', [r.owner_id]);
  await audit('code_redeem', { code, owner_id: r.owner_id, uses: r.uses, code_id: r.id });

  return json({
    ok: true,
    code,
    uses: r.uses,
    balance: Number(q?.paid_left || 0),
    remaining: Math.max(0, Number(r.max_redeems) - Number(r.used_count)),
    note: r.note || ''
  });
}

/* ── RPC 分发 ─────────────────────────────────────────────────── */
async function isAdmin(uid) {
  if (!uid) return false;
  if ((env('ADMIN_UIDS') || '').split(',').map(s => s.trim()).filter(Boolean).includes(uid)) return true;
  return !!(await one('SELECT 1 FROM da_admins WHERE id=$1', [uid]));
}

async function callRpc(name, args, user) {
  const uid = user?.id || '';
  const a = args || {};
  switch (name) {
    case 'da_pay_config_get': {
      const rows = await many("SELECT key,value FROM da_config WHERE key IN ('pay_qr','pay_wechat')");
      const cfg = {};
      for (const r of rows) {
        let v = r.value;
        try { v = JSON.parse(v); } catch {}
        if (typeof v === 'string') cfg[r.key === 'pay_qr' ? 'qr' : 'wechat'] = v;
        else if (v && typeof v === 'object') Object.assign(cfg, v);
      }
      return { qr: cfg.qr || '/assets/media/pay-qr.webp', wechat: cfg.wechat || env('PAY_WECHAT', 'yefei_liang') };
    }
    case 'da_q_get': {
      if (!uid) return null;
      /* fresh：这个人还从没领过任何发放（新用户首次同步时用本机起算值补种） */
      const claimed = await one('SELECT 1 AS x FROM da_code_grant_claims WHERE owner_id=$1 LIMIT 1', [uid]);
      await sql('INSERT INTO da_quota(owner_id) VALUES($1) ON CONFLICT (owner_id) DO NOTHING', [uid]);
      const q = await one('SELECT free_left,paid_left,chat_count FROM da_quota WHERE owner_id=$1', [uid]);
      return { ok: true, fresh: !claimed, free_left: q.free_left, paid_left: q.paid_left, chat_count: q.chat_count };
    }
    case 'da_my_code': {
      if (!uid) return null;
      let row = await one('SELECT code FROM da_user_codes WHERE owner_id=$1', [uid]);
      if (!row) {
        const c = await makeCode();
        await sql('INSERT INTO da_user_codes(owner_id,code) VALUES($1,$2) ON CONFLICT (owner_id) DO NOTHING', [uid, c]);
        row = { code: c };
      }
      return row.code;
    }
    case 'da_my_grants': {
      if (!uid) return [];
      return many(`SELECT g.id,g.code,g.uses,g.note,g.batch,g.created_at
        FROM da_code_grants g JOIN da_user_codes c ON c.code=g.code AND c.owner_id=$1
        WHERE NOT EXISTS (SELECT 1 FROM da_code_grant_claims cl WHERE cl.grant_id=g.id AND cl.owner_id=$1)
        ORDER BY g.id`, [uid]);
    }
    case 'da_claim_grant': {
      if (!uid) return 0;
      const id = Number(a.p_id || 0);
      if (!id) return 0;
      const r = await one(`WITH ins AS (
          INSERT INTO da_code_grant_claims(grant_id,owner_id) SELECT $1,$2
          WHERE EXISTS (SELECT 1 FROM da_code_grants g JOIN da_user_codes c ON c.code=g.code AND c.owner_id=$2 WHERE g.id=$1)
          ON CONFLICT DO NOTHING RETURNING grant_id
        ), upd AS (
          UPDATE da_quota SET paid_left=paid_left+(SELECT uses FROM da_code_grants WHERE id=$1),updated_at=now()
          WHERE owner_id=$2 AND EXISTS (SELECT 1 FROM ins) RETURNING paid_left
        ) SELECT (SELECT count(*) FROM ins) AS claimed, (SELECT coalesce(uses,0) FROM da_code_grants WHERE id=$1) AS uses`, [id, uid]);
      await audit('grant_claim', { uid, grant_id: id, claimed: Number(r?.claimed || 0) });
      return Number(r?.claimed || 0) ? Number(r.uses || 0) : 0;
    }
    case 'da_my_message': {
      if (!uid) return null;
      /* 优先按 uid 取（覆盖所有用户，包括没有占卜码的）；
         没有 uid 队列时再回落到按编码取（兼容早期按 user_message:<编码> 存的老数据）。 */
      const byUid = await one('SELECT value FROM da_config WHERE key=$1', ['user_messages:' + uid]);
      if (byUid?.value) {
        let v = null;
        try { v = JSON.parse(byUid.value); } catch { v = null; }
        if (Array.isArray(v)) return v.length ? v : null;
        if (v && typeof v === 'object') return v;
      }
      const c = await one('SELECT code FROM da_user_codes WHERE owner_id=$1', [uid]);
      if (!c) return null;
      const row = await one('SELECT value FROM da_config WHERE key=$1', ['user_message:' + c.code]);
      if (!row?.value) return null;
      let v = null;
      try { v = JSON.parse(row.value); } catch { return null; }
      /* 兼容两种存法：单条对象（旧） / 数组（队列，可攒多条提醒） */
      if (Array.isArray(v)) return v.length ? v : null;
      return v && typeof v === 'object' ? v : null;
    }
    case 'da_foreign_check': {
      /* 判断哪些 id 「在云端存在但不属于当前用户」——
         这些就是漏洞期间被误拉进本机的他人记录。
         只回答 yes/no，不返回任何他人的数据内容。 */
      if (!uid) return null;
      const ids = Array.isArray(a.ids) ? a.ids.map(x => String(x)).slice(0, 500) : [];
      if (!ids.length) return { foreign: [], mine: [] };
      const kind = ['threads', 'readings', 'profiles', 'letters'].includes(String(a.kind || '')) ? String(a.kind) : 'threads';
      const table = kind === 'letters' ? 'letters' : 'da_' + kind;
      const col = kind === 'letters' ? 'lid' : 'id';
      const own = kind === 'letters' ? 'user_id' : 'user_id';
      const r = await many(
        'SELECT ' + col + ' AS id FROM ' + table +
        ' WHERE ' + col + ' = ANY($1::text[]) AND (' + own + ' IS DISTINCT FROM $2)',
        [ids, uid]
      );
      const foreign = (r || []).map(x => x.id).filter(Boolean);
      return { foreign };
    }
    case 'da_err_log': {
      await sql('INSERT INTO da_err(owner_id,message,payload) VALUES($1,$2,$3::jsonb)',
        [uid || null, String(a.message || '').slice(0, 500), JSON.stringify(a)]);
      return true;
    }
    case 'da_premium_status': return { tier: 'free', active: false };
    case 'da_is_admin': return await isAdmin(uid);
    case 'da_admin_claim': {
      if (!uid) return false;
      if (String(a.p_secret || '') !== env('ADMIN_SECRET') || !env('ADMIN_SECRET')) return false;
      await sql('INSERT INTO da_admins(id) VALUES($1) ON CONFLICT DO NOTHING', [uid]);
      return true;
    }
    case 'da_admin_grant_stats': {
      if (!await isAdmin(uid)) return null;
      const r = await one('SELECT count(*)::int AS grants, coalesce(sum(uses),0)::int AS uses FROM da_code_grants');
      return r;
    }
    case 'da_admin_code_grants': {
      if (!await isAdmin(uid)) return null;
      const lines = String(a.p_lines || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      let ok = 0;
      for (const line of lines) {
        const m = line.match(/([A-Za-z0-9-]{6,10})[\s:：]*(\d+)\s*次?/i);
        if (!m) continue;
        const code = normCode(m[1]), uses = Number(m[2]);
        if (!code || !uses) continue;
        await sql('INSERT INTO da_code_grants(code,uses,note,batch,granted_by) VALUES($1,$2,$3,$4,$5)',
          [code, uses, line, String(a.p_batch || ''), uid]);
        ok++;
      }
      return { ok, granted: ok, lines: lines.length };
    }
    case 'da_admin_pay_config_set': {
      if (!await isAdmin(uid)) return false;
      for (const [k, v] of [['pay_qr', a.qr], ['pay_wechat', a.wechat]]) {
        if (v) await sql('INSERT INTO da_config(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()', [k, String(v)]);
      }
      return true;
    }
    /* ── 额度三兄弟：与原库语义一致，但作用于「当前登录用户自己」 ──
       da_q_take  消耗一次（先扣免费再扣付费）——前端每次传讯都会调它
       da_q_set   新用户首次同步时，把本机起算值写入云端（仅限「从未领过发放」的人）
       da_q_give  旧库里是「给自己加次数」；前端从未调用，且可被改前端滥用，
                  这里直接关闭（旧系统里的这个口子不必继承） */
    case 'da_q_take': {
      if (!uid) return null;
      const n = Math.max(1, Math.floor(Number(a.p_n || 1) || 1));
      await sql('INSERT INTO da_quota(owner_id) VALUES($1) ON CONFLICT (owner_id) DO NOTHING', [uid]);
      const r = await one(`WITH cur AS (
          SELECT free_left, paid_left FROM da_quota WHERE owner_id=$1 FOR UPDATE
        ), plan AS (
          SELECT
            (CASE WHEN free_left >= $2 THEN $2 ELSE free_left END)::int AS tf,
            ($2 - (CASE WHEN free_left >= $2 THEN $2 ELSE free_left END))::int AS tp,
            free_left, paid_left
          FROM cur
        ), upd AS (
          UPDATE da_quota q
             SET free_left = q.free_left - (SELECT tf FROM plan),
                 paid_left = q.paid_left - (SELECT tp FROM plan),
                 updated_at = now()
           WHERE q.owner_id = $1 AND (SELECT free_left + paid_left FROM cur) >= $2
          RETURNING q.free_left, q.paid_left
        ) SELECT (SELECT count(*) FROM upd) AS deducted,
                 (SELECT free_left FROM plan) AS free_left,
                 (SELECT paid_left FROM plan) AS paid_left,
                 (SELECT tf FROM plan) AS tf,
                 (SELECT tp FROM plan) AS tp`, [uid, n]);
      const free = Number(r?.free_left || 0), paid = Number(r?.paid_left || 0);
      if (!Number(r?.deducted || 0)) {
        return { ok: false, reason: 'NO_QUOTA', free_left: free, paid_left: paid };
      }
      const tf = Number(r?.tf || 0), tp = Number(r?.tp || 0);
      return { ok: true, free_left: free - tf, paid_left: paid - tp, free_taken: tf, paid_taken: tp };
    }
    case 'da_q_set': {
      if (!uid) return null;
      const free = Math.max(0, Math.floor(Number(a.p_free || 0) || 0));
      const paid = Math.max(0, Math.floor(Number(a.p_paid || 0) || 0));
      /* 只允许「真正的空白新号」写入：没领过发放、没被发过额度、当前余额仍是默认值。
         否则任何人都能把自己余额改成 999 —— 这是旧库里留下的口子，不继承。 */
      const claimed = await one('SELECT 1 AS x FROM da_code_grant_claims WHERE owner_id=$1 LIMIT 1', [uid]);
      const granted = await one(`SELECT 1 AS x FROM da_code_grants g
        JOIN da_user_codes c ON c.code = g.code WHERE c.owner_id=$1 LIMIT 1`, [uid]);
      const cur = await one('SELECT free_left,paid_left FROM da_quota WHERE owner_id=$1', [uid]);
      const cf = Number(cur?.free_left || 0), cp = Number(cur?.paid_left || 0);
      if (claimed || granted || cp > 0 || cf > 1) {
        return { ok: false, reason: 'ALREADY_SET', free_left: cf, paid_left: cp };
      }
      await sql(`INSERT INTO da_quota(owner_id,free_left,paid_left) VALUES($1,$2,$3)
        ON CONFLICT (owner_id) DO UPDATE SET free_left=EXCLUDED.free_left, paid_left=EXCLUDED.paid_left, updated_at=now()`,
        [uid, free, paid]);
      const q = await one('SELECT free_left,paid_left FROM da_quota WHERE owner_id=$1', [uid]);
      return { ok: true, free_left: q.free_left, paid_left: q.paid_left };
    }
    case 'da_q_give': {
      /* 旧库的「给自己加次数」入口：前端无调用点，且可被篡改前端滥用 → 关闭 */
      return { ok: false, reason: 'DISABLED' };
    }
    case 'da_admin_list_codes': {
      if (!await isAdmin(uid)) return [];
      return many('SELECT id,label,hint,max_uses,used_count,expires_at,disabled FROM da_codes ORDER BY id DESC LIMIT 500');
    }
    case 'da_admin_disable_code': {
      if (!await isAdmin(uid)) return false;
      await sql('UPDATE da_codes SET disabled=$2 WHERE id=$1', [Number(a.p_id || 0), !!a.p_disabled]);
      return true;
    }
    case 'da_admin_redemptions': {
      if (!await isAdmin(uid)) return [];
      return many('SELECT * FROM da_redemptions ORDER BY id DESC LIMIT 500');
    }
    case 'da_admin_stats': {
      if (!await isAdmin(uid)) return null;
      const u = await one('SELECT count(*)::int AS users FROM da_users');
      const q = await one('SELECT coalesce(sum(free_left),0)::int AS free, coalesce(sum(paid_left),0)::int AS paid FROM da_quota');
      return { ...u, ...q };
    }
    case 'da_redeem_code':
      return { ok: false, error: 'REDEEM_DISABLED', message: '现在只支持扫码备注或微信转账' };
    case 'da_ask_authorize': {
      if (!uid) return null;
      const ticket = newId();
      await sql('INSERT INTO da_ask_log(owner_id,ticket,payload) VALUES($1,$2,$3::jsonb)', [uid, ticket, JSON.stringify(a)]);
      return { ticket, ok: true };
    }
    case 'da_ask_consume': {
      if (!uid) return false;
      const r = await one('DELETE FROM da_ask_log WHERE owner_id=$1 AND ticket=$2 RETURNING ticket', [uid, String(a.p_ticket || '')]);
      return !!r;
    }
    case 'da_admin_generate_codes': {
      if (!await isAdmin(uid)) return [];
      const n = Math.min(500, Math.max(1, Number(a.p_count || 10)));
      const out = [];
      for (let i = 0; i < n; i++) {
        const plain = 'DA-' + Array.from(crypto.randomBytes(4)).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('');
        const hash = crypto.createHash('sha256').update(plain).digest('hex');
        await sql('INSERT INTO da_codes(code_hash,batch_id,label,max_uses) VALUES($1,$2,$3,$4)',
          [hash, String(a.p_batch || ''), plain, Number(a.p_uses || 1)]);
        out.push(plain);
      }
      return out;
    }
    default:
      return { ok: false, error: 'UNKNOWN_RPC', message: '未知接口：' + name };
  }
}

/* ── 表查询（letters / da_backups） ───────────────────────────── */
const SAFE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TABLES = new Set(['letters', 'da_backups', 'da_ask_log', 'da_err',
  'da_threads', 'da_readings', 'da_profiles', 'da_user_devices']);
function ident(s) { if (!SAFE.test(String(s))) throw new Error('非法字段'); return String(s); }

/* 表白名单：静态名单 + 动态放行（库里确实存在且有归属列的表）。
   这样以后新增表不会因为忘了改名单就全线失败，同时归属列保证用户隔离照旧。 */
async function tableAllowed(table) {
  if (TABLES.has(table)) return true;
  const r = await one("SELECT 1 AS ok FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name IN ('user_id','owner_id') LIMIT 1", [table]);
  return !!r;
}
function value(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}
function where(filters, user, deviceId, table) {
  const out = [], params = [];
  if (table === 'letters') {
    const nullClaim = (filters || []).some(f => f.col === 'user_id' && f.op === 'is' && f.value === null);
    if (user && !nullClaim) { out.push('user_id=$' + (params.push(user.id))); }
    else if (!user) {
      const dev = (filters || []).find(f => f.col === 'device_id' && f.op === 'eq');
      if (dev) out.push('device_id=$' + (params.push(dev.value)));
      else if (deviceId) out.push('device_id=$' + (params.push(deviceId)));
      else out.push('false');
    }
  } else if (user) {
    const col = (table === 'da_threads' || table === 'da_readings' || table === 'da_profiles' || table === 'da_user_devices' || table === 'da_star_notes')
      ? 'user_id' : 'owner_id';
    out.push(col + '=$' + (params.push(user.id)));
  } else {
    /* ★ 未登录时绝不能放行整表。
       以前这里什么都不加 → SELECT * FROM da_threads 返回所有用户的传讯记录，
       任何人不带 token 就能读到别人的完整聊天（da_profiles / da_readings 同理）。
       现在一律按 device_id 限死；连设备号都没有就直接 false（查不到任何行）。 */
    const dev = (filters || []).find(f => f.col === 'device_id' && f.op === 'eq');
    if (dev) out.push('device_id=$' + (params.push(dev.value)));
    else if (deviceId) out.push('device_id=$' + (params.push(deviceId)));
    else out.push('false');
  }
  for (const f of filters || []) {
    const c = ident(f.col);
    if (f.op === 'is') { out.push(c + ' IS ' + (f.value === null ? 'NULL' : 'NOT NULL')); continue; }
    if (f.op === 'in') {
      const arr = (Array.isArray(f.value) ? f.value : [f.value]).map(value);
      if (!arr.length) { out.push('false'); continue; }
      out.push(c + ' IN (' + arr.map(v => '$' + (params.push(v))).join(',') + ')'); continue;
    }
    const op = ({ eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'LIKE' })[f.op] || '=';
    out.push(c + ' ' + op + ' $' + (params.push(value(f.value))));
  }
  return { clause: out.length ? ' WHERE ' + out.join(' AND ') : '', params };
}

async function tableQuery(body, user) {
  const table = ident(body.table);
  if (!await tableAllowed(table)) throw new Error('不允许访问该表：' + table);
  const deviceId = body.deviceId || '';
  const op = body.op || 'select';
  const filters = body.filters || [];
  /* 插入语句没有 WHERE，归属列由 spec.own 自动填；
     若沿用 where() 的参数会导致占位符整体错位（$1 无对应列 → 类型无法推断） */
  const w = (op === 'insert') ? { clause: '', params: [] } : where(filters, user, deviceId, table);
  const params = [...w.params];
  if (op === 'select') {
    let q = 'SELECT * FROM ' + table + w.clause;
    if ((body.order || []).length) {
      q += ' ORDER BY ' + body.order.map(o => ident(o.col) + (o.desc ? ' DESC' : ' ASC')).join(',');
    }
    if (body.limit) { q += ' LIMIT $' + (params.push(Math.min(1000, Number(body.limit) || 300))); }
    const rows = await many(q, params);
    return body.maybeSingle ? (rows[0] || null) : rows;
  }
  if (op === 'insert') {
    const rows = Array.isArray(body.rows) ? body.rows : [body.rows || {}];
    if (!rows.length) return [];
    /* 各表的归属列与冲突规则不同，统一在这里处理 */
    const spec = {
      letters: { own: 'user_id', key: ['lid'], update: false, from: { id: 'lid' } },
      da_threads: { own: 'user_id', key: ['id'], update: true },
      da_readings: { own: 'user_id', key: ['id'], update: true },
      da_profiles: { own: 'user_id', key: ['id'], update: true },
      da_user_devices: { own: 'user_id', key: ['user_id', 'device_id'], update: true },
      da_star_notes: { own: 'user_id', key: ['id'], update: false, from: { id: 'id' } },
      da_backups: { own: 'owner_id', key: ['id'], update: false },
      da_ask_log: { own: 'owner_id', key: ['id'], update: false },
      da_err: { own: 'owner_id', key: ['id'], update: false },
      da_visit: { own: 'owner_id', key: ['id'], update: false }
    }[table] || { own: 'owner_id', key: ['id'], update: false };
    if (user) rows.forEach(r => {
      if (spec.own && !r[spec.own]) r[spec.own] = user.id;
      if (spec.from) for (const k of Object.keys(spec.from)) if (!r[k] && r[spec.from[k]]) r[k] = r[spec.from[k]];
    });
    /* da_user_devices 的 first_seen / last_seen 是 NOT NULL 且没有默认值，
       前端只传 device_id → 必须在这里补 now()，
       否则设备登记每次都报 NOT NULL 违反，用户的「换设备恢复历史」就断了。 */
    if (table === 'da_user_devices') {
      rows.forEach(r => {
        if (!r.first_seen) r.first_seen = new Date().toISOString();
        if (!r.last_seen) r.last_seen = new Date().toISOString();
      });
    }
    const cols = [...new Set(rows.flatMap(r => Object.keys(r)))].map(ident);
    const vals = [], marks = [];
    for (const r of rows) {
      marks.push('(' + cols.map(c => '$' + (params.push(value(r[c])))).join(',') + ')');
    }
    const setCols = cols.filter(c => spec.key.indexOf(c) < 0 && c !== spec.own);
    /* 设备表重复登记时只刷新 last_seen，first_seen 保留首次登记时间 */
    const keepOnUpdate = (table === 'da_user_devices') ? ['first_seen'] : [];
    const updCols = setCols.filter(c => keepOnUpdate.indexOf(c) < 0);
    const q = 'INSERT INTO ' + table + ' (' + cols.join(',') + ') VALUES ' + marks.join(',') +
      ' ON CONFLICT (' + spec.key.join(',') + ')' +
      (spec.update && updCols.length
        ? ' DO UPDATE SET ' + updCols.map(c => c + '=EXCLUDED.' + c).join(',') +
          (table === 'da_user_devices' ? '' : ', synced_at=now()')
        : ' DO NOTHING') +
      ' RETURNING *';
    return many(q, params);
  }
  if (op === 'update') {
    const patch = { ...(body.patch || {}) };
    delete patch.id;
    const cols = Object.keys(patch).map(ident);
    if (!cols.length) return [];
    const set = cols.map(c => c + '=$' + (params.push(value(patch[c])))).join(',');
    const q = 'UPDATE ' + table + ' SET ' + set + w.clause + ' RETURNING *';
    return many(q, params);
  }
  if (op === 'delete') {
    return many('DELETE FROM ' + table + w.clause + ' RETURNING *', params);
  }
  throw new Error('未知操作：' + op);
}

/* 绑定邮箱：登录态已证明身份，不需要短信；邮箱成为账号的第二把钥匙 */
async function bindEmail(user, email) {
  const e = normEmail(email);
  if (!validEmail(e)) return bad('邮箱格式不对', 400, 'INVALID_EMAIL');
  const other = await one('SELECT id FROM da_users WHERE email=$1 AND id<>$2', [e, user.id]);
  if (other) return bad('这个邮箱已经绑在别的账号上了', 409, 'EMAIL_TAKEN');
  const u = await one('UPDATE da_users SET email=$1 WHERE id=$2 RETURNING id, phone, email', [e, user.id]);
  await audit('bind_email', { uid: user.id });
  return json(u);
}

/* 昵称与头像：存到账号行，换设备后保留人设与形象 */
async function updateProfile(user, patch) {
  patch = patch || {};
  const nick = String(patch.nickname || '').slice(0, 24) || null;
  const avatar = String(patch.avatar || '').slice(0, 200000) || null;
  const u = await one(
    'UPDATE da_users SET nickname=COALESCE($1,nickname), avatar=COALESCE($2,avatar) WHERE id=$3 RETURNING id, nickname, avatar',
    [nick, avatar, user.id]);
  await audit('update_profile', { uid: user.id });
  return json(u);
}

module.exports = {
  json, bad, env, sql, one, many,
  normPhone, normCode, normEmail, validPhone, validEmail,
  signJwt, verifyJwt, bearer, requireUser,
  otpCode, otpHash, newId, deliverCode, audit,
  authSend, authVerify, applyPayment, handleWebhook, callRpc, tableQuery,
  sessionFor, ensureSecrets, exchangeLegacy, bindEmail, updateProfile,
  redeemCode,
  aliyunSign, encodeRfc3986
};
