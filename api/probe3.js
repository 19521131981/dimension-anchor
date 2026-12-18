module.exports = async function handler(req, res) {
  let info = 'none';
  try {
    const L = require('../lib/da-lib.js');
    info = 'lazy-require keys=' + Object.keys(L).length;
  } catch (e) { info = 'require-failed: ' + e.message; }
  res.status(200).json({ ok: true, where: 'lazy', info: info });
};
