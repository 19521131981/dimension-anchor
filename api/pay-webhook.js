/* WorkBuddy 支付成功回调 → 新独立数据库
   地址：https://www.dimanchor.xyz/api/pay-webhook
   签名：HMAC-SHA256(rawBody, WEBHOOK_SECRET)，放 x-webhook-signature: sha256=<hex> */
const { handleWebhook, json } = require('../lib/da-lib.js');

async function handler(req) {
  if (req.method === 'OPTIONS') return json({ ok: true }, 204);
  if (req.method !== 'POST') return json({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
  return handleWebhook(req);
}

module.exports = handler;
