/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR — 全站公告 & 补偿到账
   ----------------------------------------------------------------------
   任何页面都会执行：已登录 → 自动领取云端待发的次数 → 弹一次公告。
   次数本身存在本机（DA_ACCESS），所以「到账」只能是用户打开页面时领取；
   这里把领取做成与页面无关，用户在哪儿都能收到。
   ══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var SEEN = 'DA_NOTICE_20261202';
  var busy = false;

  function loadScript(src) {
    return new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = resolve;
      document.head.appendChild(s);
    });
  }

  /* 页面上没引次数组件时补一份，保证在任何页面都能领取 */
  function ensureParts() {
    var jobs = [];
    if (!window.DA_ACCESS) jobs.push(loadScript('assets/js/da-access.js?v=20261204a'));
    if (!window.DA_USERCODE) jobs.push(loadScript('assets/js/da-usercode.js?v=20261204b'));
    return Promise.all(jobs);
  }

  function style() {
    if (document.getElementById('danotice-style')) return;
    var s = document.createElement('style');
    s.id = 'danotice-style';
    s.textContent = [
      '.danotice{position:fixed;inset:0;z-index:200;display:grid;place-items:center;padding:22px;',
      'background:rgba(10,6,22,.7);opacity:0;transition:opacity .3s ease}',
      '.danotice.is-on{opacity:1}',
      '.danotice__box{width:min(92vw,352px);padding:26px 22px 18px;border-radius:16px;text-align:center;',
      'background:linear-gradient(168deg,rgba(48,33,78,.99),rgba(26,18,45,.99));',
      'border:1px solid rgba(215,197,164,.42);box-shadow:0 30px 70px -28px rgba(0,0,0,.85);',
      'color:#F7F0FF;transform:translateY(10px);transition:transform .3s ease}',
      '.danotice.is-on .danotice__box{transform:none}',
      '.danotice__k{margin:0 0 9px;font-size:9.5px;letter-spacing:.3em;color:rgba(240,220,180,.7)}',
      '.danotice__t{margin:0 0 12px;font-family:var(--serif,serif);font-size:20px;letter-spacing:.1em;color:#FFEFC9}',
      '.danotice__d{margin:0 0 18px;font-size:13px;line-height:1.95;color:rgba(240,232,255,.84)}',
      '.danotice__d b{color:#FFE3A8;font-weight:600}',
      '.danotice__btn{width:100%;padding:11px 0;border-radius:999px;cursor:pointer;font-size:13px;',
      'letter-spacing:.16em;color:#FFF8E8;border:1px solid rgba(215,197,164,.5);',
      'background:linear-gradient(180deg,rgba(126,94,200,.92),rgba(74,52,140,.92))}'
    ].join('');
    document.head.appendChild(s);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  /* 通用小卡片：新人补贴和给单个用户的留言共用同一套样式。 */
  function showCard(opt) {
    style();
    if (document.getElementById('danoticeLive')) return false;
    var el = document.createElement('div');
    el.id = 'danoticeLive';
    el.className = 'danotice';
    el.innerHTML =
      '<div class="danotice__box" role="dialog" aria-modal="true" aria-label="' + esc(opt.title || '站内留言') + '">' +
        '<p class="danotice__k">' + esc(opt.kicker || 'A NOTE FOR YOU') + '</p>' +
        '<h2 class="danotice__t">' + esc(opt.title || '') + '</h2>' +
        '<p class="danotice__d">' + String(opt.body || '') + '</p>' +
        '<button class="danotice__btn" type="button">' + esc(opt.button || '收下了') + '</button>' +
      '</div>';
    document.body.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('is-on'); });
    var btn = el.querySelector('.danotice__btn');
    function close() {
      el.classList.remove('is-on');
      setTimeout(function () { el.remove(); }, 320);
    }
    btn.addEventListener('click', close);
    el.addEventListener('click', function (e) { if (e.target === el) close(); });
    btn.focus();
    return true;
  }

  function show(added) {
    return showCard({
      kicker: 'A SMALL GIFT',
      title: '新人补贴',
      body: '送你 <b>' + added + ' 次</b>，已经放进次数里了。<br><br>' +
        '这个站是一个人做的。用起来哪里别扭、哪里看不懂，' +
        '都可以直接说，我会改。',
      button: '收到了'
    });
  }

  /* 给单个用户的小纸条：按专属编码从云端读取，读完在本机记一次。
     这样发放次数和留言可以一起到，不会打扰其他用户。 */
  var noteBusy = false;
  function showPersonalNote() {
    if (noteBusy) return;
    if (!window.DA_AUTH || typeof DA_AUTH.uid !== 'function' || !DA_AUTH.uid()) return;
    noteBusy = true;
    Promise.resolve(DA_AUTH.init()).then(function () {
      var c = DA_AUTH.client();
      if (!c || !c.database || typeof c.database.rpc !== 'function') return null;
      return c.database.rpc('da_my_message');
    }).then(function (r) {
      var raw = r && r.data;
      if (!raw) return;
      /* 服务端可能返回单条对象（旧）或数组（队列，可攒多条提醒） */
      var list = Array.isArray(raw) ? raw : [raw];
      var msgs = list.filter(function (m) { return m && typeof m === 'object' && m.id; });
      if (!msgs.length) return;
      var idx = 0;
      function next() {
        if (idx >= msgs.length) return;
        var msg = msgs[idx++];
        var id = String(msg.id || '');
        var seenKey = 'DA_USER_MSG_' + id;
        try { if (localStorage.getItem(seenKey) === '1') { next(); return; } } catch (e) {}
        var tries = 0;
        function place() {
          if (document.getElementById('danoticeLive')) {
            if (tries++ < 20) setTimeout(place, 350);
            return;
          }
          var shown = showCard({
            kicker: msg.kicker || 'A NOTE FOR YOU',
            title: msg.title || '',
            body: msg.body || '',
            button: msg.button || '收下了'
          });
          if (shown) {
            try { localStorage.setItem(seenKey, '1'); } catch (e) {}
            /* 这张收下了才弹下一张 */
            setTimeout(next, 700);
          }
        }
        setTimeout(place, 1400);
      }
      next();
    }).catch(function () {}).then(function () { noteBusy = false; });
  }

  function run() {
    if (busy) return;
    if (!window.DA_AUTH || typeof DA_AUTH.uid !== 'function' || !DA_AUTH.uid()) return;
    busy = true;
    showPersonalNote();

    /* 领取必须每次都做：之前只要弹过一次公告就不再拉取，
       结果用户后来付的款一直挂着领不到。弹窗只负责提示，不负责领取。 */
    ensureParts().then(function () {
      busy = false;
      if (!window.DA_USERCODE || typeof DA_USERCODE.claimAll !== 'function') return;
      DA_USERCODE.claimAll().then(function (r) {
        var added = (r && r.added) || 0;
        if (added <= 0 || localStorage.getItem(SEEN) === '1') return;
        /* 只有发放备注里明确写了「新人 / 欢迎 / welcome」的才是新人补贴。
           以前只要 claimAll 到账就弹「新人补贴 送你 X 次」，把用户付费
           或作者手工补的 9 次也说成系统白送，造成误会。普通到账交给
           次数胶囊的 toast 提示，不在这里弹。 */
        var notes = (r && Array.isArray(r.notes)) ? r.notes : [];
        var isGift = notes.some(function (n) { return /新人|欢迎|welcome|新用户/i.test(n); });
        if (!isGift) return;
        try { localStorage.setItem(SEEN, '1'); } catch (e) {}
        show(added);
      }).catch(function () {});
    });
  }


  /* ══ 自愈 ══════════════════════════════════════════════════════════
     页面脚本没加载完整时，用户看到的是「点了没反应 / 白屏 / 卡住」，
     但刷新也可能还是坏的（缓存里是半套文件）。这里兜一个出口：
     连续出现脚本错误，就浮一条提示，点一下带时间戳重载并清掉半套缓存。 */
  var errCount = 0, healShown = false;
  function showHeal() {
    if (healShown) return;
    healShown = true;
    var bar = document.createElement('div');
    bar.id = 'daHeal';
    bar.style.cssText = [
      'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:300;',
      'display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:12px;',
      'font-size:12px;color:#FFF3DC;background:rgba(46,32,74,.96);',
      'border:1px solid rgba(215,197,164,.46);box-shadow:0 16px 40px -20px rgba(0,0,0,.9)'
    ].join('');
    bar.innerHTML = '<span>有几张图或脚本没下来</span>' +
      '<button id="daHealBtn" type="button" style="padding:6px 12px;border-radius:999px;cursor:pointer;' +
      'font-size:12px;color:#1E1633;background:#F3DFB4;border:0">重新载入</button>';
    document.body.appendChild(bar);
    bar.querySelector('#daHealBtn').addEventListener('click', function () {
      /* 以前这里 clear 整个 sessionStorage，把未完成的验证码挑战一起清掉，
         用户永远回不到输码页。只换 URL 参数就够了。 */
      var u = new URL(location.href);
      u.searchParams.delete('r');
      u.searchParams.set('r', String(Date.now()));
      location.replace(u.toString());
    });
  }
  /* 只统计「资源本身没下来」（图片 / 脚本 / 样式），
     运行时报错与 Promise 拒绝太常见，多半是扩展或无伤大雅的小问题，
     之前把它们也算进去，页面明明好好的也会弹「没加载完整」。 */
  window.addEventListener('error', function (e) {
    var t = e && e.target;
    var tag = t && t.tagName;
    if (tag !== 'SCRIPT' && tag !== 'LINK' && tag !== 'IMG') return;
    errCount += 1;
    if (errCount >= 4) setTimeout(showHeal, 800);
  }, true);


  /* ══ 版本心跳 ══════════════════════════════════════════════════════
     刷新后看到的还是旧页面，多半是微信 / 手机浏览器把 HTML 缓存了，
     服务端写的 no-store 它们不一定听。这里问一句线上的部署号：
       · 第一次来：记住，不刷
       · 部署号变了（刚发了新版）：自动重载到新文档，带时间戳绕开缓存
       · 停留期间又发了新版：只浮一条提示，不打断正在做的事
     对比用的两端都是同一个部署号，不再拿日期戳去比 commit。 */
  var VER_KEY = 'DA_SEEN_VER';
  var RELOAD_KEY = 'DA_VER_RELOADED';
  var updateBarShown = false;

  function getStore(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function setStore(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  function remoteVersion() {
    return fetch('/api/version', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) { return d && d.v && d.v !== 'dev' ? d.v : ''; })
      .catch(function () { return ''; });
  }

  /* 同一个版本只自动重载一次，避免缓存没更新时来回刷 */
  function hardReload(v) {
    try {
      if (sessionStorage.getItem(RELOAD_KEY) === v) return;
      sessionStorage.setItem(RELOAD_KEY, v);
    } catch (e) {}
    var u = new URL(location.href);
    u.searchParams.set('_rd', String(Date.now()));
    location.replace(u.toString());
  }

  function showUpdateBar(v) {
    if (updateBarShown) return;
    updateBarShown = true;
    var bar = document.createElement('div');
    bar.id = 'daUpd';
    bar.style.cssText = [
      'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:290;',
      'display:flex;align-items:center;gap:10px;padding:9px 14px;border-radius:999px;',
      'font-size:12px;color:#FFF3DC;background:rgba(46,32,74,.96);',
      'border:1px solid rgba(215,197,164,.46);box-shadow:0 16px 40px -20px rgba(0,0,0,.9)'
    ].join('');
    bar.innerHTML = '<span>有新版本</span>' +
      '<button id="daUpdBtn" type="button" style="padding:5px 11px;border-radius:999px;cursor:pointer;' +
      'font-size:12px;color:#1E1633;background:#F3DFB4;border:0">更新</button>' +
      '<button id="daUpdX" type="button" style="background:none;border:0;color:rgba(255,243,220,.5);' +
      'font-size:14px;cursor:pointer;padding:0 2px">×</button>';
    document.body.appendChild(bar);
    bar.querySelector('#daUpdX').addEventListener('click', function () { bar.remove(); });
    bar.querySelector('#daUpdBtn').addEventListener('click', function () { hardReload(v); });
  }

  /* 发现新版只浮一条提示，由用户点「更新」再换到新文档；
     绝不自动重载——登录/输入验证码/传讯时被刷掉过太多次。 */
  function checkVer() {
    if (document.hidden || authBusy()) return;
    remoteVersion().then(function (v) {
      if (!v) return;
      var stored = getStore(VER_KEY);
      if (!stored) { setStore(VER_KEY, v); return; }   /* 首次访问，记住即可 */
      if (stored === v) return;                        /* 已经是最新 */
      setStore(VER_KEY, v);
      showUpdateBar(v);
    });
  }


  /* ══ 后台切回守护 ══════════════════════════════════════════════════
     手机浏览器（尤其微信）把页面丢到后台久了会回收 WebView，
     切回来时可能是一片黑或白——JS 上下文没了，但地址栏还在。
     这里检测到「页面没内容」就自动重载一次，用户不用手动关掉重开。 */
  function pageLooksBlank() {
    try {
      if (!document.body) return true;
      if (document.body.children.length === 0) return true;
      var txt = (document.body.innerText || '').replace(/\s+/g, '');
      if (txt.length < 6) return true;
      if (document.body.scrollHeight < 60) return true;
      return false;
    } catch (e) { return true; }
  }

  function recoverIfBlank() {
    if (authBusy()) return;          /* 登录中绝不自动刷新 */
    if (!pageLooksBlank()) return;
    /* 按页面分别计数：原来只有 15 秒节流、没有上限，根因没修好时会
       每 15 秒刷一次，用户看到的就是「一直白屏闪一下又被刷掉」。 */
    var key = 'DA_BLANK_FIX_' + location.pathname;
    var st = {};
    try { st = JSON.parse(sessionStorage.getItem(key) || '{}') || {}; } catch (e) {}
    if (Date.now() - Number(st.at || 0) < 15000) return;
    st.n = Number(st.n || 0) + 1;
    st.at = Date.now();
    try { sessionStorage.setItem(key, JSON.stringify(st)); } catch (e) {}
    if (st.n > 2) {
      /* 两次自动重载还没好，就停下来，别把用户困在重载循环里 */
      showHeal();
      return;
    }
    location.reload();
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    setTimeout(recoverIfBlank, 500);
    /* 从后台切回来，最可能已经发了新版：静默检查，是新版就自动换过去 */
    setTimeout(function () { checkVer(false); }, 700);
  });
  window.addEventListener('pageshow', function (e) {
    if (e && e.persisted) setTimeout(recoverIfBlank, 300);   /* 从 bfcache 恢复 */
  });
  window.addEventListener('focus', function () {
    setTimeout(recoverIfBlank, 600);
  });
  setTimeout(recoverIfBlank, 2500);          /* 首次加载如果没渲染出来也要救 */

  /* 判断是否正处在登录流程里。此时任何自动重载都会把验证码状态打断，
     用户看到的就是「一点登录页面就强刷、验证码永远收不到」。 */
  function authBusy() {
    try {
      /* 只有通行证弹窗打开才算登录中。原来把任何 .dialog 都算上，
         业务弹窗一开，白屏自愈和版本检查就全废了。 */
      var dlg = document.getElementById('authDlg');
      if (dlg && !dlg.hidden) return true;
      var raw = localStorage.getItem('DA2_PENDING_OTP');
      if (raw) {
        var p = JSON.parse(raw);
        /* 过期挑战要当场清掉，否则用户关掉弹窗后 forever 被判定「登录中」 */
        if (p && p.verificationId && Date.now() - Number(p.at || 0) < 30 * 60 * 1000) return true;
        localStorage.removeItem('DA2_PENDING_OTP');
      }
    } catch (e) {}
    return false;
  }

  function boot() {
    /* 到账时顺手再看一眼有没有新的个人留言：
       用户停在页面上不动，次数胶囊自动领取后也能收到。 */
    document.addEventListener('da:claimed', function () {
      setTimeout(showPersonalNote, 1000);
    });
    /* beat 早已不存在，这行曾抛 ReferenceError 让 boot 后面全不执行
       （公告、版本检查、到账领取全废）。直接用 ensureParts 即可。 */
    ensureParts();
    setTimeout(run, 1200);
    /* 打开页面 300ms 查一次；发现新版只提示，不打断正在进行的登录/输入。 */
    setTimeout(function () { checkVer(false); }, 300);
    /* 停留期间只提示，不打断对话；切后台回来时上面的监听会自动换新版 */
    setInterval(function () { checkVer(false); }, 60000);
    if (window.DA_AUTH && typeof DA_AUTH.onChange === 'function') {
      DA_AUTH.onChange(function () { setTimeout(run, 800); });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
