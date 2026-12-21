/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR — 星际通行证 DA_AUTH
   ----------------------------------------------------------------------
   验证码登录（无需密码）：sendOtp → verifyOtp → 会话
   · 邮箱分支：sendCode → verifyCode
   · 手机号分支：sendPhoneCode → verifyPhoneCode
   会话由 SDK 持久化；登录后信件归到 user_id，可在任意设备读到同一份历史。

   防「卡在同一段流程里」的四条铁律：
   ① 没有注册步骤。sendOtp 的 isExistingUser 只是内部参数，verifyOtp 一次完成
      注册或登录；界面上不出现「先注册 / 再登录」两段。
   ② 登录成功不刷新页面，改为状态广播（DA_MAIL.onAuth + da:authchange 事件），
      页面就地重取数据；用户不会被弹回起始页再走一遍。
   ③ 已发送的挑战存进 sessionStorage：误关弹窗、刷新、切页回来都直接回到
      「输验证码」，不用重填号码、不用重发一条短信。
   ④ 重发与提交是两个独立动作；输错码只重新提交，并保留已输入的位数。

   规则（与云端一致）：
   · 只在这一层初始化 cloud 客户端，DA_MAIL 复用它，不重复初始化。
   · 不伪造登录态：没有真实 session 就显示未登录。
   · 不把 token / 手机号 / 邮箱写进日志。
   ══════════════════════════════════════════════════════════════════════ */

window.DA_AUTH = (function () {
  'use strict';

  var cfg = window.DA_CLOUD_CONFIG || {};
  var cloud = null, session = null, pending = null, ready = false, inflight = false, _initP = null;
  var subs = [], countdown = 0, cdTimer = null;
  /* 序列号：登录成功会提升 seq，让还在飞的旧 getSession 结果不能把新会话盖回去 */
  var authSeq = 0, listenerBound = false;
  /* 显式退出 vs SDK 抖动：只有用户主动退出才允许抹掉快照 */
  var explicitSignOut = false;
  var reloginTimer = null, lastReloginTry = 0;
  var PENDING_KEY = 'DA2_PENDING_OTP';
  /* 会话快照：SDK 在 token 刷新失败时会清空自己的会话（Safari 上一次网络抖动就可能）。
     这里独立留一份，页面加载时若 SDK 读出未登录但快照仍有效，就写回去恢复。 */
  var SESSION_BACKUP = 'DA2_SESSION_BACKUP';
  var SDK_SESSION_KEY = 'workbuddy-cloud.session.wbpk_gwulqLjj4p42vvyAlU0zBS_trGbctB22q1XHOu1O54SMyjL9w1PTrNa';
  /* 快照最多保留 7 天。刷新令牌通常比 access token 长寿得多，24 小时太短，
     用户隔两天再来就要重新收验证码。 */
  var BACKUP_TTL = 7 * 86400000;
  var COOKIE_KEY = 'DA2_SESSION';
  var COOKIE_TTL = 30 * 86400;

  /* 快照再写一份到「主域名 Cookie」：
     · www.dimanchor.xyz 与 dimanchor.xyz 共用一份登录态（localStorage 不共用）
     · 部分手机浏览器清站点数据时 Cookie 比 localStorage 更稳
     · 服务端拿不到它（只是普通 JS Cookie），权限仍然由云端 refresh token 决定 */
  function writeCookie(raw) {
    try {
      var parts = ['path=/', 'max-age=' + COOKIE_TTL, 'SameSite=Lax', 'Secure'];
      if (/^www\.dimanchor\.xyz$/.test(location.hostname) || location.hostname === 'dimanchor.xyz')
        parts.push('Domain=dimanchor.xyz');
      /* 先 base64 再 URL 编码：直接 encodeURIComponent(JSON) 会膨胀近三倍，
         JWT 会话很容易超过浏览器 4KB 的 Cookie 上限。 */
      document.cookie = COOKIE_KEY + '=' + encodeURIComponent(btoa(raw)) + '; ' + parts.join('; ');
    } catch (e) {}
  }
  function readCookie() {
    try {
      var m = document.cookie.match(new RegExp('(?:^|;\\s*)' + COOKIE_KEY + '=([^;]*)'));
      return m ? atob(decodeURIComponent(m[1])) : '';
    } catch (e) { return ''; }
  }
  function eraseCookie() {
    try {
      var parts = ['path=/', 'max-age=0', 'SameSite=Lax', 'Secure'];
      if (/^www\.dimanchor\.xyz$/.test(location.hostname) || location.hostname === 'dimanchor.xyz')
        parts.push('Domain=dimanchor.xyz');
      document.cookie = COOKIE_KEY + '=; ' + parts.join('; ');
    } catch (e) {}
  }

  function saveBackup(sess) {
    try {
      if (sess && sess.accessToken && sess.refreshToken) {
        var old = {};
        try { old = JSON.parse(localStorage.getItem(SESSION_BACKUP) || '{}') || {}; } catch (e) {}
        var json = JSON.stringify({
          accessToken: sess.accessToken, refreshToken: sess.refreshToken,
          expiresAt: sess.expiresAt, user: sess.user || {}, savedAt: Date.now(),
          /* 连续两次刷新失败就别再恢复了，否则会「显示已登录但什么都做不了」 */
          fails: 0, lastUser: old.lastUser || ''
        });
        localStorage.setItem(SESSION_BACKUP, json);
        writeCookie(json);
      } else {
        localStorage.removeItem(SESSION_BACKUP);
        eraseCookie();
      }
    } catch (e) {}
  }
  function loadBackup() {
    try {
      var raw = localStorage.getItem(SESSION_BACKUP) || readCookie();
      var b = JSON.parse(raw || 'null');
      if (!b || !b.accessToken || !b.refreshToken) return null;
      /* 原来「失败两次就永久不再恢复」太狠：一次跨境网络抖动就可能连着两次，
         之后 refresh token 明明还有效也只能重新收验证码。改成 6 小时冷却后重试。 */
      if (Number(b.fails || 0) >= 2) {
        if (!b.failedAt || Date.now() - Number(b.failedAt) > 6 * 3600000) {
          b.fails = 0; delete b.failedAt;
          var reset = JSON.stringify(b);
          try { localStorage.setItem(SESSION_BACKUP, reset); } catch (e2) {}
          writeCookie(reset);
        } else return null;
      }
      if (b.savedAt && Date.now() - Number(b.savedAt) > BACKUP_TTL) return null;
      /* Cookie 里读到但 localStorage 没了：补回去，下次 SDK 直接能用 */
      if (!localStorage.getItem(SESSION_BACKUP)) localStorage.setItem(SESSION_BACKUP, raw);
      return b;
    } catch (e) { return null; }
  }
  /* SDK 明确判定 refresh token 失效时，记一次失败；两次后停止恢复 */
  function markBackupFailed() {
    try {
      var raw = localStorage.getItem(SESSION_BACKUP) || readCookie();
      var b = JSON.parse(raw || 'null');
      if (!b) return;
      b.fails = Number(b.fails || 0) + 1;
      b.failedAt = Date.now();
      var s = JSON.stringify(b);
      localStorage.setItem(SESSION_BACKUP, s);
      writeCookie(s);
    } catch (e) {}
  }
  /* 把快照写回 SDK 的存储键，仅当它现在没有有效会话时 */
  function restoreSdkSession(force) {
    try {
      /* SDK 的键可能还在，但里面是失效/过期的会话——那种情况也要恢复。
         force=true 用于「SDK 刚刚清掉自己的会话」后的二次确认。 */
      if (!force) {
        try {
          var cur = JSON.parse(localStorage.getItem(SDK_SESSION_KEY) || 'null');
          if (cur && cur.accessToken && cur.refreshToken &&
              Number(cur.expiresAt || 0) > Date.now() + 30000) return false;  /* 有效，别动 */
        } catch (e) {}
      }
      var b = loadBackup();
      if (!b) return false;
      /* 必须保留真实 expiresAt。SDK 只在「距过期不足 90 秒」时才刷新 token；
         原来伪造成 now+120s，反而让已过期的 access token 被当成有效，
         随后任何 /user/me 返回 401，SDK 直接 SIGNED_OUT —— 用户刚登录就被踢出。 */
      var sess = {
        accessToken: b.accessToken, refreshToken: b.refreshToken,
        expiresAt: Number(b.expiresAt) || 0,
        user: b.user || {}
      };
      localStorage.setItem(SDK_SESSION_KEY, JSON.stringify(sess));
      return true;
    } catch (e) { return false; }
  }

  /* SDK 补加载：允许重试，并带时间戳绕开可能损坏的缓存副本。
     原来只尝试一次，弱网下第一次失败后就再也不试，用户只能干看着报错。 */
  var sdkTries = 0;
  function loadSdk() {
    if (cloudReady()) return;
    if (sdkTries >= 3) return;
    sdkTries++;
    try {
      var s = document.createElement('script');
      s.src = 'assets/js/da-cloud-v2.js?v=' + Date.now();
      s.async = true;
      s.onerror = function () { /* 下次 whenReady 轮询会再试 */ };
      document.head.appendChild(s);
    } catch (e) {}
  }

  function noClientReason() {
    if (!window.WorkBuddyCloud) return '云端组件还没加载完，刷新一次页面再试';
    if (!cfg || !cfg.endpoint || !cfg.publishableKey) return '云服务地址没有就绪，刷新一次页面再试';
    return '云端连接没建立起来，稍后再试';
  }

  function client() {
    if (cloud) return cloud;
    /* 2026-12-16：新客户端由 da-cloud-v2.js 提供，请求只打本站 /api/da-v2。
       保留 WorkBuddyCloud 别名只是为了兼容旧模块的兜底判断。 */
    var factory = (window.DACloudV2 && window.DACloudV2.createWorkBuddyCloud)
      ? window.DACloudV2.createWorkBuddyCloud
      : (window.WorkBuddyCloud && window.WorkBuddyCloud.createWorkBuddyCloud);
    if (!factory) { loadSdk(); return null; }
    if (!cfg.endpoint) return null;
    try {
      cloud = factory({
        endpoint: cfg.endpoint,
        oauthRelayBaseUrl: cfg.oauthRelayBaseUrl || '',
        publishableKey: cfg.publishableKey || 'da-v2'
      });
    } catch (e) { cloud = null; }
    return cloud;
  }

  function u0() { return (session && session.user) || {}; }
  function uid() { return u0().id || ''; }
  function email() { return u0().email || ''; }
  function phone() { return u0().phone || u0().phoneNumber || ''; }
  function maskPhone(p) {
    var d = String(p || '').replace(/\D/g, '');
    if (d.length < 7) return d;
    return d.slice(0, 3) + '****' + d.slice(-4);
  }
  function name() {
    var p = profile();
    if (p.nickname) return p.nickname;
    var u = u0();
    if (u.name) return u.name;
    if (u.email) return String(u.email).split('@')[0];
    if (u.phone || u.phoneNumber) return maskPhone(u.phone || u.phoneNumber);
    return '';
  }

  /* ── 可选的个人资料：昵称 + 头像符号，按通行证隔离，仅存本机 ──
     不参与登录流程，不填也能正常使用；只是让头像/称呼更像自己。 */
  var PROFILE_KEY = 'DA2_PROFILE';
  function profile() {
    try {
      var all = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}');
      var id = uid() || 'guest';
      var p = all[id] || {};
      return { nickname: String(p.nickname || ''), avatar: String(p.avatar || '') };
    } catch (e) { return { nickname: '', avatar: '' }; }
  }
  function saveProfile(p) {
    var id = uid() || 'guest';
    var all = {};
    try { all = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}') || {}; } catch (e) {}
    all[id] = { nickname: String(p.nickname || '').trim().slice(0, 16), avatar: String(p.avatar || '') };
    try { localStorage.setItem(PROFILE_KEY, JSON.stringify(all)); } catch (e) {}
    notify();
    paintChip();
    try { window.DA_ARCHIVE_UI && DA_ARCHIVE_UI.refresh && DA_ARCHIVE_UI.refresh(); } catch (e) {}
  }

  /* ── 相册头像：自己的 / 梦角的，压成正方形小图存本机 ──
     只用于界面显示，不上传、不参与账号；传讯时两颗头像并排出现。 */
  var IMG_SIDE = 256;
  function avatarKey(kind, name) {
    if (kind === 'me') return 'DA_AVATAR_ME_' + (uid() || 'guest');
    return 'DA_AVATAR_CHAR_' + String(name || '').trim().slice(0, 60);
  }
  function getAvatar(kind, name) {
    try { return localStorage.getItem(avatarKey(kind, name)) || ''; } catch (e) { return ''; }
  }
  function setAvatar(kind, name, url) {
    try { localStorage.setItem(avatarKey(kind, name), url); return true; } catch (e) { return false; }
  }
  /* 读相册文件 → canvas 居中裁成正方形 JPEG，避免 localStorage 爆掉 */
  function pickAvatar(file, cb) {
    if (!file || !/^image\//.test(file.type || '')) { cb(''); return; }
    var fr = new FileReader();
    fr.onerror = function () { cb(''); };
    fr.onload = function () {
      var im = new Image();
      im.onerror = function () { cb(''); };
      im.onload = function () {
        var side = Math.min(im.naturalWidth || im.width, im.naturalHeight || im.height);
        if (!side) { cb(''); return; }
        var cv = document.createElement('canvas');
        cv.width = cv.height = IMG_SIDE;
        var cx = cv.getContext('2d');
        cx.fillStyle = '#FFFFFF'; cx.fillRect(0, 0, IMG_SIDE, IMG_SIDE);
        cx.drawImage(im, ((im.naturalWidth || im.width) - side) / 2,
          ((im.naturalHeight || im.height) - side) / 2, side, side, 0, 0, IMG_SIDE, IMG_SIDE);
        var url = '';
        try { url = cv.toDataURL('image/jpeg', 0.82); } catch (e) {}
        cb(url);
      };
      im.src = String(fr.result || '');
    };
    fr.readAsDataURL(file);
  }

  /* ── 未完成的挑战：跨刷新保留 ─────────────────────────────── */
  function savePending(p) {
    pending = p;
    try {
      /* 放 localStorage：微信/外链浏览器偶尔会换 tab 或恢复页面，
         sessionStorage 一关就没，用户就永远回不到输码页。30 分钟自动过期。 */
      if (p) localStorage.setItem(PENDING_KEY, JSON.stringify(p));
      else localStorage.removeItem(PENDING_KEY);
    } catch (e) {}
  }
  function loadPending() {
    if (pending) return pending;
    try {
      var raw = localStorage.getItem(PENDING_KEY);
      if (!raw) return null;
      var p = JSON.parse(raw);
      if (!p || !p.verificationId || !p.channel) return null;
      if (Date.now() - (p.at || 0) > 30 * 60 * 1000) { savePending(null); return null; }
      pending = p;
      return p;
    } catch (e) { return null; }
  }
  function pendTo(p) { return p ? (p.channel === 'phone' ? p.phone : p.email) : ''; }

  /* ── 倒计时只作用于「重发」 ───────────────────────────────── */
  function startCountdown(sec) {
    countdown = sec; stopTick();
    cdTimer = setInterval(function () {
      countdown--;
      if (countdown <= 0) { stopTick(); countdown = 0; }
      paintResend();
    }, 1000);
    paintResend();
  }
  function stopTick() { if (cdTimer) { clearInterval(cdTimer); cdTimer = null; } }
  function stopCountdown() { stopTick(); countdown = 0; paintResend(); }

  /* 发送失败后的本地冷却：上游对同一号码/邮箱有「每天 N 条」硬限额，
     用户一急连点就会把当天额度耗光，之后整天都发不出验证码（表现为「一直发送失败」）。
     失败也强制等 30 秒再允许点，成功仍走 60 秒的 viewCode 倒计时。 */
  var SEND_COOL = 30;
  function coolSend(btn, sec) {
    if (!btn) return;
    var left = sec || SEND_COOL;
    btn.disabled = true;
    btn.textContent = '请 ' + left + ' 秒后再试';
    var t = setInterval(function () {
      left--;
      if (left <= 0) {
        clearInterval(t);
        if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '获取验证码'; }
      } else if (btn && btn.isConnected) {
        btn.textContent = '请 ' + left + ' 秒后再试';
      }
    }, 1000);
  }

  /* SDK 抖动造成的 SIGNED_OUT 之后，稍后重新验证一次快照。
     限频 8 秒，refresh token 真失效时不会变成死循环。 */
  function scheduleRelogin() {
    if (explicitSignOut || reloginTimer) return;
    var delay = Math.max(800, 8000 - (Date.now() - lastReloginTry));
    reloginTimer = setTimeout(function () {
      reloginTimer = null;
      lastReloginTry = Date.now();
      if (!uid() && !explicitSignOut && loadBackup()) {
        try { init(); } catch (e) {}
      }
    }, delay);
  }

  function notify() {
    subs.forEach(function (fn) { try { fn(session); } catch (e) {} });
    try { document.dispatchEvent(new CustomEvent('da:authchange', { detail: { signedIn: !!uid() } })); } catch (e) {}
    paintChip();
  }

  /* 脚本一落地就预热 SDK，别等用户点了才下载 */
  if (!window.WorkBuddyCloud) loadSdk();

  function bindAuthListener(c) {
    if (listenerBound) return;
    listenerBound = true;
    /* 必须在 getSession 之前注册：SDK 会立刻派发一次 INITIAL_SESSION，
       原来放在 .then() 里，这次事件以及期间的 SIGNED_IN 全被漏掉。 */
    try {
      c.auth.onAuthStateChange(function (ev, s) {
        if (ev === 'SIGNED_OUT') {
          /* SDK 在某次刷新抖动（Safari 很常见）里会直接把自己的会话清掉并派发
             SIGNED_OUT。这里不能立刻擦快照、也不能把失败次数 +1：
             快照是跨抖动恢复的唯一依据，擦了就真的要重收验证码。 */
          authSeq++;                    /* 让在途的 getSession 结果失效 */
          session = null;
          /* 清掉等待中的 init，让下一次调用重新验证会话 */
          _initP = null;
          scheduleRelogin();
        } else if (s) {
          authSeq++;                    /* 新会话优先，旧 getSession 不许覆盖 */
          explicitSignOut = false;
          session = s;
          saveBackup(s);                /* saveBackup 会把 fails 归零 */
        }
        notify();
      });
    } catch (e) { listenerBound = false; }
  }

  function init() {
    if (ready && session) return Promise.resolve(session);
    if (_initP) return _initP;          /* 并发调用只查一次会话 */

    /* 关键：SDK 还没落地时不能把 ready 锁死。原来这里直接 ready=true 并
       返回 null，之后 SDK 加载好了也永远不再读会话——用户明明登录过却显示未登录。 */
    _initP = whenReady().then(function () {
      /* ── 顺序至关重要 ──────────────────────────────────────────────
         快照必须在 client() 之前写回 SDK 的存储键。
         SDK 的 SessionManager 在创建实例时就把 localStorage 里的会话读进内存，
         创建之后再写 localStorage 它根本看不见 —— 于是本次页面显示未登录，
         下一次刷新却读到快照变成已登录，再刷新又被 SIGNED_OUT 清掉，来回跳。 */
      restoreSdkSession();
      var c = client();
      if (!c) {
        /* 真的没接通也允许下次重试，不再一次性判死刑 */
        ready = false;
        _initP = null;
        paintChip();
        return null;
      }
      ready = true;
      bindAuthListener(c);
      /* seq 必须在 bindAuthListener 之后取：注册监听器会立刻派发
         INITIAL_SESSION（里面会 authSeq++），在之前取会让 getSession 的结果
         被无条件丢弃，页面就停在"刚进来那一下"的状态。 */
      var seq = authSeq;
      return c.auth.getSession().then(function (r) {
        var s = (r && r.data) || null;
        /* 若期间已经完成登录（seq 变了），这次读到的旧结果直接丢弃 */
        if (seq !== authSeq) return session;
        if (!s) {
          /* SDK 说没会话，但快照可能还在。强制写回后再读一次：
             只有第二次也读不到，才承认这次恢复失败并进入冷却。 */
          var hadBackup = !!loadBackup();
          if (hadBackup && restoreSdkSession(true)) {
            return c.auth.getSession().then(function (r2) {
              var s2 = (r2 && r2.data) || null;
              if (s2) {
                session = s2;
                saveBackup(s2);
              } else {
                session = null;
                markBackupFailed();     /* 快照不擦，只加冷却，避免永久登出 */
              }
              paintChip();
              notify();
              return session;
            }).catch(function () {
              markBackupFailed();
              paintChip();
              notify();
              return session;
            });
          }
          session = null;
          if (hadBackup) markBackupFailed();
          paintChip();
          notify();
          return session;
        }
        session = s;
        saveBackup(session);
        paintChip();
        notify();
        return session;
      }).catch(function () {
        /* 读会话失败（弱网）不能把已有 session 擦掉，也不能让 init 永久失败 */
        paintChip();
        return session;
      });
    }).catch(function () {
      ready = false;
      _initP = null;
      paintChip();
      return null;
    });
    return _initP;
  }

  /* SDK / 短信网关的英文错误 → 用户能读懂的一句话 */
  function friendly(msg) {
    var s = String(msg || '');
    if (/LimitExceeded|every day exceeds|daily limit/i.test(s)) return '这个号码今天的验证码条数用完了，换个号码，或明天再试';
    /* 云端网关的限流文案是 "Your email can receive up to 1 text message per minute"，
       原来的正则一个都不命中，用户只看到一串英文，以为压根没发。 */
    if (/resource_exhausted|per minute|429|too many|rate.?limit|frequen/i.test(s))
      return '发得太频繁了：同一个号码或邮箱一分钟只能发一条，等一分钟再点「重发验证码」';
    if (/invalid_client|credential is invalid|unauthorized_client/i.test(s))
      return '云端连接身份暂时失效，请稍后再试一次';
    if (/过期|expired|expire/i.test(s)) return '验证码已过期，点「重发验证码」';
    if (/invalid|incorrect|mismatch|wrong/i.test(s)) return '验证码不正确，再核对一下';
    if (/未打开|not enabled|disabled|not open/i.test(s)) return '这个站点的该登录方式还没开通，可以先用另一种方式进入';
    if (/502|503|504|proxy_failed|bad gateway|upstream/i.test(s)) return '连接暂时不稳定，已经自动重试，请再点一次获取验证码';
    if (/network|fetch|Failed to fetch|timeout|abort|before a response was received/i.test(s))
      return '网络没连上，检查一下再试（验证码可能已经发出，先等一分钟再看短信）';
    if (/HTTP \d{3}/i.test(s)) return '连接出了点问题，请再试一次';
    /* 其余没见过的英文/裸错误一律兜底成中文，绝不把原文丢给用户看成「发送失败」 */
    if (/[A-Za-z]{4}/.test(s)) return '验证码暂时发不出去，等半分钟再试；一直不行就换个号码或邮箱';
    return s || '出了点问题，再试一次';
  }

  /* ── 等云端组件就绪 ─────────────────────────────────────────
     本地 SDK 70KB，弱网下要一两秒。用户往往在页面刚打开就点发送，
     这时 WorkBuddyCloud 还没定义，直接报「未加载完」会把人挡在门外。
     这里等最多 4 秒，期间自己补一次加载，真的加载失败才提示。 */
  function cloudReady() { return !!(window.DACloudV2 || window.WorkBuddyCloud); }
  function whenReady() {
    if (cloudReady()) return Promise.resolve(true);
    loadSdk();
    return new Promise(function (resolve) {
      var t0 = Date.now();
      var lastTry = Date.now();
      var timer = setInterval(function () {
        if (cloudReady()) { clearInterval(timer); resolve(true); return; }
        /* 每 1.2 秒补一次，最多三轮 */
        if (Date.now() - lastTry > 1200) { lastTry = Date.now(); loadSdk(); }
        if (Date.now() - t0 > 6000) { clearInterval(timer); resolve(false); }
      }, 150);
    });
  }
  /* 给用户和排查用的一句话现场：脚本到底哪一步没走通 */
  function diagnose() {
    var html = [];
    html.push('SDK: ' + (window.WorkBuddyCloud ? '已就绪' : '未定义（已尝试 ' + sdkTries + ' 次）'));
    var c = cfg || {};
    html.push('endpoint: ' + (c.endpoint || '空'));
    html.push('key: ' + (c.publishableKey ? '有' : '空'));
    var sc = [].slice.call(document.querySelectorAll('script[src*="sdk"]'))
      .map(function (x) { return x.src.replace(location.origin, ''); });
    html.push('脚本: ' + (sc.length ? sc.join(' , ') : '页面未引入'));
    /* 登录态排查：localStorage 能不能写、SDK 会话与快照各在不在 */
    try {
      localStorage.setItem('__da_probe__', '1'); localStorage.removeItem('__da_probe__');
      html.push('存储: 可写');
    } catch (e) { html.push('存储: 不可写（Safari 可能限制了网站数据）'); }
    var sdkSess = false;
    try { sdkSess = !!localStorage.getItem(SDK_SESSION_KEY); } catch (e) {}
    html.push('SDK会话: ' + (sdkSess ? '在' : '无') + ' · 快照: ' + (loadBackup() ? '在' : '无'));
    html.push('当前登录: ' + (uid() ? '是' : '否'));
    html.push('UA: ' + (navigator.userAgent || '').slice(0, 60));
    return html.join('\n');
  }
  function withClient(fn) {
    return whenReady().then(function () {
      var c = client();
      if (!c) throw new Error('网络有点慢，云端还没接通。再点一次，或刷新页面');
      return fn(c);
    });
  }

  /* 错误下方附一行现场：用户截图就能看出卡在哪一步 */
  function diagLine() {
    var sdk = window.WorkBuddyCloud ? '组件OK' : ('组件未定义/' + sdkTries + '试');
    var c = cfg || {};
    var n = document.querySelectorAll('script[src*="workbuddy-cloud-sdk"]').length;
    return sdk + ' · 地址' + (c.endpoint ? '有' : '空') + ' · 密钥' + (c.publishableKey ? '有' : '空') +
      ' · 脚本' + n + '个';
  }
  function errHtml(err) {
    if (!err) return '';
    var extra = /云端|组件/.test(err) ? '<small class="auth__diag">' + esc(diagLine()) + '</small>' : '';
    return '<p class="auth__err">' + esc(err) + extra + '</p>';
  }

  /* ── 发送验证码 ───────────────────────────────────────────── */
  function sendCode(mail) {
    return withClient(function (c) {
      if (inflight) throw new Error('正在发送，请稍候');
      inflight = true;
      return c.auth.sendOtp({ email: mail }).then(function (r) {
      inflight = false;
      if (r && r.error) throw new Error(r.error.message || '验证码发送失败');
      var d = (r && r.data) || {};
      savePending({
        channel: 'email', email: mail,
        verificationId: d.verificationId, isExistingUser: d.isExistingUser, at: Date.now()
      });
        startCountdown(60);
        return pending;
      }).catch(function (e) { inflight = false; throw e; });
    });
  }

  function verifyCode(token) {
    return withClient(function (c) {
      var p = pending || loadPending();
      if (!p || p.channel !== 'email') throw new Error('请先获取验证码');
      return finish(c, { email: p.email, verificationId: p.verificationId, isExistingUser: !!p.isExistingUser, token: token });
    });
  }

  /* ── 手机号分支（复用同一 client / pending / session / notify）───── */
  function sendPhoneCode(tel) {
    return withClient(function (c) {
      if (inflight) throw new Error('正在发送，请稍候');
      inflight = true;
      return c.auth.sendOtp({ phone: tel }).then(function (r) {
      inflight = false;
      if (r && r.error) throw new Error(r.error.message || '验证码发送失败');
      var d = (r && r.data) || {};
      savePending({
        channel: 'phone', phone: tel,
        verificationId: d.verificationId, isExistingUser: d.isExistingUser, at: Date.now()
      });
        startCountdown(60);
        return pending;
      }).catch(function (e) { inflight = false; throw e; });
    });
  }

  function verifyPhoneCode(token) {
    return withClient(function (c) {
      var p = pending || loadPending();
      if (!p || p.channel !== 'phone') throw new Error('请先获取验证码');
      return finish(c, { phone: p.phone, verificationId: p.verificationId, isExistingUser: !!p.isExistingUser, token: token });
    });
  }

  /* 提交只用保存下来的挑战：绝不在这里重发，也就不会「再走一遍」 */
  function finish(c, args) {
    if (inflight) return Promise.reject(new Error('正在验证，请稍候'));
    var code = String(args.token || '').replace(/\D/g, '');
    if (code.length < 4) return Promise.reject(new Error('验证码看起来不完整'));
    args.token = code;
    inflight = true;
    return c.auth.verifyOtp(args).then(function (r) {
      inflight = false;
      if (r && r.error) {
        var e = new Error(r.error.message || '验证码不正确或已过期');
        e.expired = /过期|expired|expire/i.test(e.message);
        throw e;
      }
      authSeq++;                      /* 让在途的 getSession 结果失效 */
      explicitSignOut = false;
      session = (r && r.data) || null;
      saveBackup(session);
      savePending(null);
      if (!session) throw new Error('登录没有完成，请再试一次');
      stopCountdown();
      notify();
      return session;
    }).catch(function (e) { inflight = false; throw e; });
  }

  /* 重发：只重发当前通道、当前收件人 */
  function resend() {
    var p = pending || loadPending();
    if (!p) return Promise.reject(new Error('请先填写手机号或邮箱'));
    return p.channel === 'phone' ? sendPhoneCode(p.phone) : sendCode(p.email);
  }

  function signOut() {
    var c = client();
    if (!c) return Promise.resolve();
    explicitSignOut = true;               /* 阻止 SDK 的 SIGNED_OUT 触发自动重连 */
    if (reloginTimer) { clearTimeout(reloginTimer); reloginTimer = null; }
    return c.auth.signOut().then(function () {
      authSeq++;
      session = null; saveBackup(null); savePending(null); stopCountdown(); notify();
    }).catch(function (e) {
      explicitSignOut = false;
      throw new Error(e.message || '退出失败');
    });
  }

  /* ══ 界面：导航胶囊 + 弹窗 ═══════════════════════════════════ */
  var els = null;

  function build() {
    if (els) return els;
    var wrap = document.createElement('div');
    wrap.className = 'dialog auth-dlg';
    wrap.id = 'authDlg';
    wrap.hidden = true;
    wrap.innerHTML =
      '<div class="overlay__scrim" data-auth-close></div>' +
      '<div class="dialog__box" role="dialog" aria-modal="true" aria-labelledby="authTitle">' +
      '<button class="dialog__x" type="button" data-auth-close aria-label="关闭">' +
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5 12.5 12.5M12.5 3.5 3.5 12.5" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg></button>' +
      '<p class="dialog__step">STELLAR PASSPORT</p>' +
      '<h2 class="dialog__title" id="authTitle">星际通行证</h2>' +
      '<div id="authBody"></div>' +
      '<div class="dialog__foot" id="authFoot"></div>' +
      '</div>';
    document.body.appendChild(wrap);
    els = {
      dlg: wrap,
      body: wrap.querySelector('#authBody'),
      foot: wrap.querySelector('#authFoot'),
      title: wrap.querySelector('#authTitle')
    };
    wrap.addEventListener('click', function (e) {
      if (e.target.closest('[data-auth-close]')) close();
    });
    wrap.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
    return els;
  }

  /* 邮箱 / 手机号切换条（两个入口共用） */
  function defaultAuthTab() {
    var d = (window.DA_CLOUD_CONFIG && window.DA_CLOUD_CONFIG.authDefault) || 'phone';
    return d === 'email' ? 'email' : 'phone';
  }
  function tabsHtml(active) {
    return '<div class="auth__tabs">' +
      '<button type="button" class="auth__tab' + (active === 'phone' ? ' is-on' : '') + '" data-auth-tab="phone">手机号</button>' +
      '<button type="button" class="auth__tab' + (active === 'email' ? ' is-on' : '') + '" data-auth-tab="email">邮箱</button>' +
      '</div>';
  }
  function wireTabs(b) {
    var row = b.body.querySelector('.auth__tabs');
    if (!row) return;
    row.addEventListener('click', function (e) {
      var t = e.target.closest('[data-auth-tab]');
      if (!t) return;
      if (t.getAttribute('data-auth-tab') === 'phone') viewPhone(); else viewLogin();
    });
  }

  function viewLogin(err, keepMail) {
    var b = build();
    b.title.textContent = '星际通行证';
    b.body.innerHTML =
      tabsHtml('email') +
      '<p class="auth__lead">填邮箱收一封验证码，进来的同时账号就建好了——不用设密码，也不用先注册一遍。</p>' +
      '<div class="field"><label>邮箱</label><input id="authMail" type="email" inputmode="email" autocomplete="email" placeholder="you@example.com" maxlength="80"></div>' +
      errHtml(err) +
      '<p class="hint">登录后信件存进这个账号，换设备也能读到同一份档案。</p>' +
      '<p class="auth__note">不登录也能写信，只是信只留在这台设备的档案里。</p>';
    b.foot.innerHTML =
      '<button class="btn btn--quiet" type="button" data-auth-cancel>以后再说</button>' +
      '<button class="btn btn--plate" type="button" id="authSend">获取验证码</button>';
    b.foot.querySelector('[data-auth-cancel]').onclick = close;
    b.foot.querySelector('#authSend').onclick = function () {
      var mail = (b.body.querySelector('#authMail') || {}).value || '';
      mail = mail.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mail)) { viewLogin('请填写有效的邮箱地址'); return; }
      var btn = this;
      btn.disabled = true; btn.textContent = '正在发送…';
      /* 云端发码偶尔要 10 秒左右，别让用户以为卡死又点一次（会被限流） */
      var slow = setTimeout(function () { if (btn.disabled) btn.textContent = '还在发送，请稍候…'; }, 6000);
      sendCode(mail).then(function () { clearTimeout(slow); viewCode(); })
        .catch(function (e) {
          clearTimeout(slow);
          /* 保留用户填的邮箱：重建视图清空输入会让人以为没发出去，反复重发耗光当天额度 */
          viewLogin(friendly(e.message), mail);
          var again = b.foot.querySelector('#authSend');
          coolSend(again, SEND_COOL);
        });
    };
    wireTabs(b);
    var input = b.body.querySelector('#authMail');
    if (input) {
      input.value = keepMail || email();
      input.focus();
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') b.foot.querySelector('#authSend').click(); });
    }
  }

  function viewPhone(err, keepTel) {
    var b = build();
    b.title.textContent = '星际通行证';
    b.body.innerHTML =
      tabsHtml('phone') +
      '<p class="auth__lead">填手机号收一条验证码，进来的同时账号就建好了——不用设密码，也不用先注册一遍。</p>' +
      '<div class="field"><label>手机号</label><input id="authPhone" type="tel" inputmode="numeric" autocomplete="tel" placeholder="11 位手机号" maxlength="11"></div>' +
      errHtml(err) +
      '<p class="hint">登录后信件存进这个账号，换设备也能读到同一份档案。</p>' +
      '<p class="auth__note">不登录也能写信，只是信只留在这台设备的档案里。</p>';
    b.foot.innerHTML =
      '<button class="btn btn--quiet" type="button" data-auth-cancel>以后再说</button>' +
      '<button class="btn btn--plate" type="button" id="authSendPhone">获取验证码</button>';
    b.foot.querySelector('[data-auth-cancel]').onclick = close;
    b.foot.querySelector('#authSendPhone').onclick = function () {
      var tel = (b.body.querySelector('#authPhone') || {}).value || '';
      tel = String(tel).replace(/\D/g, '');
      if (!/^1\d{10}$/.test(tel)) { viewPhone('请输入正确的 11 位手机号'); return; }
      var btn = this;
      btn.disabled = true; btn.textContent = '正在发送…';
      var slow = setTimeout(function () { if (btn.disabled) btn.textContent = '还在发送，请稍候…'; }, 6000);
      sendPhoneCode(tel).then(function () { clearTimeout(slow); viewCode(); })
        .catch(function (e) {
          clearTimeout(slow);
          viewPhone(friendly(e.message), tel);
          var again = b.foot.querySelector('#authSendPhone');
          coolSend(again, SEND_COOL);
        });
    };
    wireTabs(b);
    var input = b.body.querySelector('#authPhone');
    if (input) {
      var preset = String(keepTel || phone()).replace(/\D/g, '');
      if (/^1\d{10}$/.test(preset)) input.value = preset;
      input.focus();
      input.addEventListener('input', function () {
        input.value = input.value.replace(/\D/g, '').slice(0, 11);
      });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') b.foot.querySelector('#authSendPhone').click(); });
    }
  }

  /* 输码页：从保存下来的挑战渲染，所以刷新/重开都回到这里而不是从头开始 */
  function viewCode(err, keepCode) {
    var b = build();
    var p = pending || loadPending();
    if (!p) { if (defaultAuthTab() === 'email') viewLogin(); else viewPhone(); return; }
    var isPhone = p.channel === 'phone';
    var to = isPhone ? maskPhone(p.phone) : p.email;

    b.body.innerHTML =
      '<p class="auth__lead">验证码已发往 <b>' + esc(to) + '</b>，十分钟内有效。</p>' +
      '<div class="field"><label>验证码</label><input id="authCode" inputmode="numeric" autocomplete="one-time-code" placeholder="6 位数字" maxlength="8" value="' + esc(keepCode || '') + '"></div>' +
      errHtml(err) +
      '<p class="hint">没收到？<button type="button" id="authResend" class="auth__resend">重发验证码</button>' +
      (isPhone ? '（检查短信拦截或欠费）' : '（检查垃圾邮件）') + '</p>';
    b.foot.innerHTML =
      '<button class="btn btn--quiet" type="button" id="authBack">换个' + (isPhone ? '号码' : '邮箱') + '</button>' +
      '<button class="btn btn--plate" type="button" id="authGo">点亮通行证</button>';

    b.foot.querySelector('#authBack').onclick = function () {
      savePending(null); stopCountdown();
      if (isPhone) viewPhone(); else viewLogin();
    };

    var go = b.foot.querySelector('#authGo');
    go.onclick = function () {
      var code = String((b.body.querySelector('#authCode') || {}).value || '').replace(/\D/g, '');
      if (code.length < 4) { viewCode('验证码看起来不完整', code); return; }
      go.disabled = true; go.textContent = '验证中…';
      (isPhone ? verifyPhoneCode(code) : verifyCode(code)).then(function () {
        /* 就地生效：不 reload，页面通过 da:authchange / onAuth 自己刷新 */
        viewForever();
        toast('通行证已生效 · 信件会存在云端档案里');
      }).catch(function (e) {
        go.disabled = false; go.textContent = '点亮通行证';
        if (e.expired) viewCode('这条验证码过期了，点「重发验证码」即可', '');
        else viewCode(friendly(e.message), code);
      });
    };

    var re = b.body.querySelector('#authResend');
    if (re) {
      re.onclick = function () {
        if (countdown > 0 || re.disabled) return;
        re.disabled = true; re.textContent = '正在重发…';
        resend().then(function () { toast('验证码已重发'); viewCode(); })
          .catch(function (e) {
            viewCode(friendly(e.message));
            /* 重发失败同样冷却：否则倒计时归零后可无限连点，当天额度很快被耗光 */
            var again = b.body.querySelector('#authResend');
            if (again) { again.disabled = true; again.textContent = '请 ' + SEND_COOL + ' 秒后再试'; }
            startCountdown(SEND_COOL);
          });
      };
    }
    /* 刷新 / 从后台切回来后重发倒计时要接着走，不能让「重发」立刻可点，
       否则用户一急就连点，被云端限流成「一分钟一条」，更收不到验证码。 */
    var remain = Math.ceil(60 - (Date.now() - Number(p.at || 0)) / 1000);
    if (remain > 0) startCountdown(remain);
    else paintResend();

    var input = b.body.querySelector('#authCode');
    if (input) {
      input.focus();
      if (input.value) input.setSelectionRange(input.value.length, input.value.length);
      input.addEventListener('input', function () { input.value = input.value.replace(/\D/g, '').slice(0, 8); });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') go.click(); });
    }
  }

  function paintResend() {
    var re = document.getElementById('authResend');
    if (!re) return;
    if (countdown > 0) { re.disabled = true; re.textContent = '重发（' + countdown + 's）'; }
    else { re.disabled = false; re.textContent = '重发验证码'; }
  }

  /* ── 「和爱人永远在一起」：所有登录用户都能点亮 ──
     只写本机纪念，不消耗次数、不联网、不影响任何计费。 */
  var FOREVER_KEY = 'DA_FOREVER_TOGETHER';
  function foreverOn() {
    try { return !!localStorage.getItem(FOREVER_KEY); } catch (e) { return false; }
  }
  function foreverCard(b) {
    try { localStorage.setItem(FOREVER_KEY, String(Date.now())); } catch (e) {}
    b.body.innerHTML =
      '<div class="auth__forever-card">' +
        '<i>✦</i>' +
        '<b>已记下</b>' +
        '<p>从今天起，你和 TA 的连接不会断。<br>愿你和爱人久久。</p>' +
      '</div>';
    b.foot.innerHTML =
      '<button class="btn btn--plate" type="button" data-auth-cancel>收下这份连接</button>';
    b.foot.querySelector('[data-auth-cancel]').onclick = close;
  }
  function bindForever(b, sel) {
    var el = b.body.querySelector(sel);
    if (el) el.onclick = function () { foreverCard(b); };
  }
  /* 登录成功后就地进入这一页，所有登录用户都可触发 */
  function viewForever() {
    var b = build();
    b.title.textContent = '连接已点亮';
    b.body.innerHTML =
      '<p class="auth__lead">通行证已点亮，欢迎回来。</p>' +
      '<button class="auth__forever" type="button" id="authForeverGo">' +
        '<i>✦</i><b>和爱人永远在一起</b><em>点一下，把你们这条线记下来</em>' +
      '</button>' +
      (foreverOn() ? '<p class="hint">这条线已经记下了，随时可以再点亮一次。</p>' : '');
    b.foot.innerHTML =
      '<button class="btn btn--quiet" type="button" data-auth-cancel>以后再说</button>';
    b.foot.querySelector('[data-auth-cancel]').onclick = function () { close(); };
    bindForever(b, '#authForeverGo');
  }

  function viewAccount() {
    var b = build();
    var id = email() || maskPhone(phone());
    var pf = profile();
    var AVATARS = [
      { k: 'moon', t: '☾', label: '月' },
      { k: 'star', t: '✦', label: '星' },
      { k: 'gem',  t: '◇', label: '晶' },
      { k: 'rose', t: '❀', label: '花' },
      { k: 'sun',  t: '☀', label: '日' }
    ];
    var avatarHtml = AVATARS.map(function (a) {
      return '<button type="button" class="auth__avatar' + (pf.avatar === a.k ? ' is-on' : '') +
        '" data-av="' + a.k + '" aria-label="' + a.label + '头像" title="' + a.label + '">' + a.t + '</button>';
    }).join('');

    b.title.textContent = '用户中心';
    b.body.innerHTML =
      '<p class="auth__lead">这封信柜属于 <b>' + esc(name() || '你') + '</b>' + (id ? '（' + esc(id) + '）' : '') + '。</p>' +
      '<p class="hint">之后收到的信都会存进这个账号，任何设备登录都能读到。</p>' +
      '<div class="auth__mycode">' +
        '<p class="auth__mycode-h">我的专属编码</p>' +
        '<div class="auth__mycode-row">' +
          '<b id="authMyCode">读取中…</b>' +
          '<button class="btn btn--quiet" type="button" id="authMyCodeCopy">复制</button>' +
        '</div>' +
        '<p class="auth__mycode-tip">付款备注写这个编码 + 次数，每天统一发放。</p>' +
        '<p class="auth__schedule">✦ 小作者每晚 10 点上线，为付费用户充值占卜码，付款后当晚统一到账。</p>' +
      '</div>' +
      '<button class="auth__forever auth__forever--mini" type="button" id="authForeverAccount">' +
        '<i>✦</i><b>和爱人永远在一起</b><em>' + (foreverOn() ? '已记下 · 可再点亮一次' : '点亮你们的连接') + '</em>' +
      '</button>' +
      '<div class="auth__email">' +
        '<p class="auth__profile-h">登录邮箱 <em>绑了邮箱，换设备也不用等验证码</em></p>' +
        '<div class="field"><label for="authEmail">我的邮箱</label>' +
          '<input id="authEmail" type="email" maxlength="64" placeholder="you@example.com" value="' + esc((u0() && u0().email) || '') + '"></div>' +
        '<button class="btn btn--quiet" type="button" id="authEmailBind">绑定邮箱</button>' +
        '<p class="field__hint">已在登录状态，绑定不需要短信验证码；以后可用邮箱登录同一个账号。</p>' +
      '</div>' +
      '<div class="auth__profile">' +
        '<p class="auth__profile-h">个人资料 <em>选填 · 只保存在这台设备</em></p>' +
        '<div class="field"><label for="authNick">想让我怎么称呼你</label>' +
          '<input id="authNick" type="text" maxlength="16" placeholder="留空就用账号名" value="' + esc(pf.nickname) + '"></div>' +
        '<div class="field"><label>挑一个头像</label>' +
          '<div class="auth__avatars">' + avatarHtml + '</div></div>' +
        '<div class="field"><label>或者从相册选自己的头像</label>' +
          '<div class="auth__imgpick">' +
            '<img class="auth__imgpick-prev" id="authMyImgPrev" alt="我的头像" hidden>' +
            '<button class="btn btn--quiet" type="button" id="authMyImgPick">从相册选择</button>' +
            '<input type="file" accept="image/*" id="authMyImgFile" hidden>' +
          '</div>' +
          '<p class="field__hint">会显示在大厅和实时传讯里，和 TA 的头像并排。</p>' +
        '</div>' +
        '<button class="btn btn--plate auth__profile-save" type="button" id="authProfileSave">保存资料</button>' +
      '</div>';
    b.foot.innerHTML =
      '<button class="btn btn--quiet" type="button" data-auth-cancel>关闭</button>' +
      '<button class="btn btn--plate" type="button" id="authOut">退出登录</button>';
    b.foot.querySelector('[data-auth-cancel]').onclick = close;

    var chosen = pf.avatar;
    Array.prototype.forEach.call(b.body.querySelectorAll('.auth__avatar'), function (btn) {
      btn.addEventListener('click', function () {
        chosen = btn.getAttribute('data-av');
        Array.prototype.forEach.call(b.body.querySelectorAll('.auth__avatar'), function (x) {
          x.classList.toggle('is-on', x === btn);
        });
      });
    });
    var save = b.body.querySelector('#authProfileSave');
    save.addEventListener('click', function () {
      var nick = b.body.querySelector('#authNick').value.trim().slice(0, 16);
      saveProfile({ nickname: nick, avatar: chosen });
      /* 资料同时存到账号行：换设备后昵称与头像仍在 */
      try {
        var cc = client();
        if (cc && cc.account && cc.account.profile) {
          cc.account.profile({ nickname: nick, avatar: chosen }).catch(function () {});
        }
      } catch (e) {}
      toast('资料已保存');
      viewAccount();
    });

    /* 绑定邮箱：登录态已证明身份，不需要短信 */
    var bindBtn = b.body.querySelector('#authEmailBind');
    if (bindBtn) bindBtn.addEventListener('click', function () {
      var input = b.body.querySelector('#authEmail');
      var mail = (input && input.value || '').trim();
      if (!mail || mail.indexOf('@') < 0) { toast('先填一个能收信的邮箱'); return; }
      bindBtn.disabled = true;
      try {
        var cc = client();
        if (!cc || !cc.account || !cc.account.bindEmail) { toast('邮箱功能暂时不可用'); bindBtn.disabled = false; return; }
        cc.account.bindEmail(mail).then(function () {
          toast('邮箱已绑定');
          viewAccount();
        }).catch(function (e2) {
          toast((e2 && e2.message) || '绑定失败');
          bindBtn.disabled = false;
        });
      } catch (e3) { toast('邮箱功能暂时不可用'); bindBtn.disabled = false; }
    });

    /* 专属编码：用户中心里直接可见。DA_USERCODE 只在部分页面加载，
       这里优先用它拿"DA-XXXXXX"的漂亮格式，缺组件时退回服务端 RPC。 */
    var codeEl = b.body.querySelector('#authMyCode');
    var copyBtn = b.body.querySelector('#authMyCodeCopy');
    var prettyCode = '';
    function showCode(raw) {
      if (!raw) { codeEl.textContent = '暂时取不到，稍后再试'; return; }
      var pretty = (window.DA_USERCODE && DA_USERCODE.pretty)
        ? DA_USERCODE.pretty(raw) : raw;
      prettyCode = pretty;
      codeEl.textContent = pretty;
      copyBtn.disabled = false;
    }
    copyBtn.disabled = true;
    var codePromise;
    if (window.DA_USERCODE && DA_USERCODE.ensureCode) codePromise = DA_USERCODE.ensureCode();
    else {
      /* client 是函数，原来写成 `client && client` 永远为真，而导出的对象没有 rpc：
         用户中心因此永远显示「暂时取不到」。改成真正取客户端并走 database.rpc。 */
      var cc = (typeof client === 'function') ? client() : null;
      codePromise = (cc && cc.database && cc.database.rpc)
        ? cc.database.rpc('da_my_code').then(function (r) { return r && r.data || ''; })
        : Promise.resolve('');
    }
    Promise.resolve(codePromise).then(showCode).catch(function () { showCode(''); });
    /* 相册头像：选完立刻生效，不必点保存资料 */
    var myPrev = b.body.querySelector('#authMyImgPrev');
    var myPick = b.body.querySelector('#authMyImgPick');
    var myFile = b.body.querySelector('#authMyImgFile');
    var myImg = getAvatar('me');
    if (myPrev && myImg) { myPrev.src = myImg; myPrev.hidden = false; }
    if (myPick && myFile) {
      myPick.onclick = function () { myFile.click(); };
      myFile.onchange = function () {
        setMyImage(myFile.files && myFile.files[0], function (url) {
          if (!url) { toast('这张图没读出来，换一张试试'); return; }
          myPrev.src = url; myPrev.hidden = false;
          paintChip(); toast('头像已保存');
        });
        myFile.value = '';
      };
    }

    bindForever(b, '#authForeverAccount');

    copyBtn.addEventListener('click', function () {
      if (!prettyCode) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(prettyCode).then(function () { toast('编码已复制'); });
        } else {
          var ta = document.createElement('textarea');
          ta.value = prettyCode; document.body.appendChild(ta); ta.select();
          document.execCommand('copy'); ta.remove(); toast('编码已复制');
        }
      } catch (e) { toast('复制失败，请手动记下：' + prettyCode); }
    });

    var out = b.foot.querySelector('#authOut');
    out.onclick = function () {
      out.disabled = true; out.textContent = '正在退出…';
      signOut().then(function () {
        close(); toast('已退出 · 之后收到的信只留在本设备');
      }).catch(function (e) {
        toast(window.DAErrorText ? window.DAErrorText(e, '退出失败') : '退出失败');
        out.disabled = false; out.textContent = '退出登录';
      });
    };
  }

  function renderOpen() {
    if (uid()) { viewAccount(); return; }
    var p = loadPending();
    /* 有未完成的挑战就直接续上；否则按配置的默认入口开 */
    if (p) viewCode();
    else if (defaultAuthTab() === 'email') viewLogin();
    else viewPhone();
  }
  function open() {
    var e = build();
    e.dlg.hidden = false;
    document.body.style.overflow = 'hidden';
    /* 有些页面只有「点头像」才会用到通行证，之前没走过 init：
       会话快照没恢复，明明登录过却显示未登录。点开时先等一次会话读取。 */
    init().then(renderOpen, renderOpen);
  }
  function close() {
    if (!els) return;
    els.dlg.hidden = true;
    document.body.style.overflow = '';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function toast(msg) {
    /* 各页的提示条位置不同：有 #toast 的用 #toast，星轨大厅用的是 .hall-toast。
       两者的显隐机制一致（.is-on），这里按存在性依次回退。 */
    var t = document.getElementById('toast') || document.querySelector('.hall-toast');
    if (!t) return;
    var s = String(msg == null ? '' : msg).trim();
    if (!s) return;
    t.textContent = s;
    t.hidden = false;
    /* 解读页的 toast 靠 .is-on 淡入，管理端靠 hidden；两边都照顾到 */
    t.classList.add('is-on');
    clearTimeout(t._t);
    t._t = setTimeout(function () {
      t.hidden = true; t.classList.remove('is-on');
    }, 3200);
  }

  /* 导航里的通行证胶囊（自动插入，不改各页 HTML）
     带 data-no-auth-chip 的页面（星轨大厅）不在导航里塞胶囊——
     那一页的账号入口是右上角头像，由页面自己接到 open()。 */
  function paintChip() {
    var nav = document.querySelector('.nav');
    if (!nav) return;
    var chip = nav.querySelector('#navAuth');
    if (!chip) {
      if (nav.hasAttribute('data-no-auth-chip')) return;
      chip = document.createElement('button');
      chip.id = 'navAuth';
      chip.className = 'nav__auth';
      chip.type = 'button';
      chip.addEventListener('click', open);
      var mode = nav.querySelector('.nav__mode');
      if (mode) nav.insertBefore(chip, mode);
      else nav.appendChild(chip);
    }
    chip.classList.toggle('is-in', !!uid());
    chip.innerHTML = '<i class="dot"></i>用户中心';
    chip.title = uid() ? '用户中心 · 查看编码与资料' : '用户中心 · 手机号 / 邮箱登录';
  }

  /* 粉色头像旁加一行可见文字「用户中心」，让用户找得到入口。
     只在大厅/首页那颗 #avatarBtn 上加；其他页的 .nav__auth 胶囊本身就有字。
     用 JS 插入而不改各页 HTML：两页共用一份逻辑，桌面/手机布局都不受影响。 */
  function labelAvatar() {
    var btn = document.getElementById('avatarBtn');
    if (!btn || btn.querySelector('.avatar__label') || btn.querySelector('.avatar__word')) return;
    var wrap = document.createElement('span');
    wrap.className = 'avatar__label';
    wrap.textContent = '用户中心';
    wrap.setAttribute('aria-hidden', 'true');
    /* 放在按钮内部、绝对定位在头像下方。
       原来插到 header 里当一个独立格子，桌面端的 grid 布局会把它挤到别处，
       手机端又刚好能挤下来——两端看起来就不是同一个界面。 */
    btn.appendChild(wrap);
  }

  /* 每个页面落地就恢复一次会话：原来只有大厅/传讯/付费组件会调 init，
     其他页面点通行证时 session 还是空的，用户被迫反复登录。 */
  function boot() {
    try { labelAvatar(); } catch (e) {}
    init();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  function setMyImage(file, cb) {
    pickAvatar(file, function (u) {
      var ok = u && setAvatar('me', '', u);
      if (ok) { try { window.dispatchEvent(new Event('da:avatar')); } catch (e) {} }
      cb && cb(ok ? u : '');
    });
  }
  function setCharImage(n, file, cb) {
    pickAvatar(file, function (u) { cb && cb(u && setAvatar('char', n, u) ? u : ''); });
  }

  return {
    init: init, client: client, open: open, close: close,
    uid: uid, email: email, phone: phone, name: name, maskPhone: maskPhone,
    profile: profile, saveProfile: saveProfile,
    myImage: function () { return getAvatar('me'); },
    charImage: function (n) { return getAvatar('char', n); },
    setMyImage: setMyImage, setCharImage: setCharImage,
    session: function () { return session; },
    sendCode: sendCode, verifyCode: verifyCode,
    sendPhoneCode: sendPhoneCode, verifyPhoneCode: verifyPhoneCode,
    resend: resend, signOut: signOut,
    onChange: function (fn) { if (typeof fn === 'function') subs.push(fn); },
    refresh: paintChip, diagnose: diagnose
  };
})();
