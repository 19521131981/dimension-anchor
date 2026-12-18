const L = require('../lib/da-lib.js');
module.exports = async function handler(req, res) {
  res.status(200).json({ ok: true, where: 'top-level-require', keys: Object.keys(L).length });
};
