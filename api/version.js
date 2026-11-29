/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR · 版本心跳
   前端定时问一句「现在线上的版本号是多少」，和页面里加载的对比。
   不一致就提示用户更新，不用他们自己猜要不要刷新。
   版本号取自 Vercel 注入的部署 commit，每次部署都会变。
   ══════════════════════════════════════════════════════════════════════ */
'use strict';

module.exports = function (req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.status(200).json({
    v: process.env.VERCEL_GIT_COMMIT_SHA || process.env.VERCEL_DEPLOYMENT_ID || 'dev',
    at: Date.now()
  });
};
