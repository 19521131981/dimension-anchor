/* 云服务公开配置（publishableKey 本身不含权限，服务端按 Origin 校验）
   ------------------------------------------------------------------
   云服务只放行它自己的域名：跨域直连会拿到 403 access_denied。
   所以部署在别处（Vercel / 自有域名）时，请求要走同源路径：
   浏览器 → 本站 /.cloud/... → Vercel rewrite 转发到云服务。
   同源请求浏览器不会带 Origin 头，云服务即放行。

   SELF_HOSTS：走同源代理的站点域名（后缀匹配）。
   不在名单里的域名（例如 WorkBuddy 自己的托管站）仍直连原地址。 */
(function () {
  'use strict';

  var DIRECT = 'https://hall-of-constellations.app.workbuddy.host';
  var SELF_HOSTS = ['vercel.app', 'dimanchor.xyz'];

  function isSelf() {
    var h = String(location.hostname || '');
    if (!h) return false;
    for (var i = 0; i < SELF_HOSTS.length; i++) {
      var s = SELF_HOSTS[i];
      if (h === s || h.slice(-(s.length + 1)) === '.' + s) return true;
    }
    return false;
  }

  function endpoint() {
    /* 2026-12-16 迁移：登录、鉴权、用户数据统一走本站 Vercel Function。 */
    return '/api/da-v2';
  }

  /* 旧通道（过渡期发码用）必须走本站同源代理：
     WorkBuddy 云有 Origin 白名单，浏览器直连会被 403（前端表现为「无网络」）。 */
  function legacyEndpoint() {
    var h = String(location.hostname || '');
    if (h === 'dimanchor.xyz' || h === 'www.dimanchor.xyz' ||
        h === 'vercel.app' || h.slice(-10) === '.vercel.app') {
      return location.origin + '/api/cloud';
    }
    return DIRECT;
  }

  window.DA_CLOUD_CONFIG = {
    /* 新通道：Vercel 自建后端 + 新库 */
    endpoint: endpoint(),
    /* 旧通道标识：仅用于登录发码与故障自愈回退 */
    legacyEndpoint: legacyEndpoint(),
    legacyPublishableKey: 'wbpk_gwulqLjj4p42vvyAlU0zBS_trGbctB22q1XHOu1O54SMyjL9w1PTrNa',
    /* 登录是否也切到新后端：等腾讯云短信凭证就绪后置 true */
    newAuth: false,
    /* 默认登录方式：'phone'（阿里云短信认证）| 'email'（Resend 邮箱验证码）
       改这一个值就能把新用户的默认入口切到邮箱，不用改其它代码。
       2026-12-21：Resend 域名 dimanchor.xyz 已验证通过、实测送达，
       新用户默认入口切到邮箱；手机号入口保留，老用户照旧可用。 */
    authDefault: 'email',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_gwulqLjj4p42vvyAlU0zBS_trGbctB22q1XHOu1O54SMyjL9w1PTrNa'
  };
})();
