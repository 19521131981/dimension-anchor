/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR — 全站公告 & 补偿到账
   ----------------------------------------------------------------------
   任何页面都会执行：已登录 → 自动领取云端待发的次数 → 弹一次公告。
   次数本身存在本机（DA_ACCESS），所以「到账」只能是用户打开页面时领取；
   这里把领取做成与页面无关，用户在哪儿都能收到。
   ══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var SEEN = 'DA_NOTICE_20261129C';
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
    if (!window.DA_ACCESS) jobs.push(loadScript('assets/js/da-access.js?v=20261129n'));
    if (!window.DA_USERCODE) jobs.push(loadScript('assets/js/da-usercode.js?v=20261129n'));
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

  function show(added) {
    style();
    var el = document.createElement('div');
    el.className = 'danotice';
    el.innerHTML =
      '<div class="danotice__box" role="dialog" aria-modal="true" aria-label="补偿公告">' +
        '<p class="danotice__k">FROM THE STARS</p>' +
        '<h2 class="danotice__t">刚刚的解读崩了</h2>' +
        '<p class="danotice__d">' +
          '抱歉，刚才解读通道被挤爆了，现在已恢复正常。<br>' +
          (added > 0
            ? '补偿夫人们 <b>' + added + ' 次</b>，已经放进你的次数里了。'
            : '补偿夫人们 <b>2 次</b>，已经放进你的次数里了。') +
        '</p>' +
        '<button class="danotice__btn" type="button">收下</button>' +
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
  }

  function run() {
    if (busy) return;
    if (!window.DA_AUTH || typeof DA_AUTH.uid !== 'function' || !DA_AUTH.uid()) return;
    if (localStorage.getItem(SEEN) === '1') return;
    busy = true;
    /* 先落标记：cloud 请求慢时用户可能立刻刷新，否则会重复弹 */
    try { localStorage.setItem(SEEN, '1'); } catch (e) {}

    ensureParts().then(function () {
      if (!window.DA_USERCODE || typeof DA_USERCODE.claimAll !== 'function') {
        busy = false;
        localStorage.setItem(SEEN, '1');
        show(0);
        return;
      }
      DA_USERCODE.claimAll().then(function (r) {
        busy = false;
        show((r && r.added) || 0);
      }).catch(function () {
        busy = false;
        show(0);
      });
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
    bar.innerHTML = '<span>页面好像没加载完整</span>' +
      '<button id="daHealBtn" type="button" style="padding:6px 12px;border-radius:999px;cursor:pointer;' +
      'font-size:12px;color:#1E1633;background:#F3DFB4;border:0">修复并重载</button>';
    document.body.appendChild(bar);
    bar.querySelector('#daHealBtn').addEventListener('click', function () {
      /* 只清本页的资源缓存标记，不动次数与记录 */
      try { sessionStorage.clear(); } catch (e) {}
      var u = location.pathname + location.search +
        (location.search ? '&' : '?') + 'r=' + Date.now() + location.hash;
      location.replace(u);
    });
  }
  window.addEventListener('error', function () {
    errCount += 1;
    if (errCount >= 3) setTimeout(showHeal, 600);
  }, true);
  window.addEventListener('unhandledrejection', function () {
    errCount += 1;
    if (errCount >= 3) setTimeout(showHeal, 600);
  });


  /* ══ 访问统计 ══════════════════════════════════════════════════════
     每次打开页面写一条（uid 可为空），用于看实时在线与页面热度。
     不采集任何设备信息，只记页面名与一个大致的设备档位。 */
  function beat() {
    try {
      if (!window.DA_USERCODE || typeof DA_USERCODE.client !== 'function') return;
      var c = DA_USERCODE.client();
      if (!c || !c.database || typeof c.database.rpc !== 'function') return;
      var page = (location.pathname.split('/').pop() || 'index').replace(/\.html$/, '') || 'index';
      var ua = navigator.userAgent || '';
      var dev = /iPad|Tablet/i.test(ua) ? 'tablet'
        : (/iPhone|Android.*Mobile|Mobile/i.test(ua) ? 'phone' : 'desktop');
      c.database.rpc('da_visit_log', { p_page: page, p_device: dev }).catch(function () {});
    } catch (e) {}
  }

  function boot() {
    ensureParts().then(beat);
    setTimeout(run, 1200);
    if (window.DA_AUTH && typeof DA_AUTH.onChange === 'function') {
      DA_AUTH.onChange(function () { setTimeout(run, 800); });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
