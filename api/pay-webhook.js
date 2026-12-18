/* WorkBuddy 支付成功回调 → 新独立数据库
   地址：https://www.dimanchor.xyz/api/pay-webhook
   签名：HMAC-SHA256(rawBody, WEBHOOK_SECRET)，放 x-webhook-signature: sha256=<hex> */
const { json, bad, handleWebhook, ensureSecrets } = require('../lib/da-lib.js');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'METHOD_NOT_ALLOWED' }); return; }
  await ensureSecrets();
  const out = await handleWebhook(req);
  res.status(out.status || 200).json(out.body);
};
