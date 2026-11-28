/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR — 登录回馈弹窗
   ----------------------------------------------------------------------
   云端按「专属编码」发放次数（da_code_grants），用户在主页登录后自动领取：
   1. 已登录 → 调 da_my_grants 取未领取的发放；
   2. 逐条 claim，写入本机权益（DA_ACCESS.grant）；
   3. 本机记一个「已提示」标记，只弹一次；
   4. 弹窗告知这次到账多少，不做任何付费暗示。
   ══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var SEEN_KEY = 'DA_NOTICE_20261129A';
  var busy = false;

  function signedIn() {
    return !!(window.DA_AUTH && typeof DA_AUTH.uid === 'function' && DA_AUTH.uid());
  }

  function style() {
    if (document.getElementById('giftpop-style')) return;
    var s = document.createElement('style');
    s.id = 'giftpop-style';
    s.textContent = [
      '.giftpop{position:fixed;inset:0;z-index:120;display:grid;place-items:center;',
      'background:rgba(12,7,26,.62);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);',
      'opacity:0;transition:opacity .32s ease;padding:22px}',
      '.giftpop.is-on{opacity:1}',
      '.giftpop__box{position:relative;width:min(92vw,360px);padding:26px 22px 20px;border-radius:16px;',
      'background:linear-gradient(165deg,rgba(46,32,74,.98),rgba(28,20,48,.99));',
      'border:1px solid rgba(215,197,164,.42);box-shadow:0 30px 70px -30px rgba(0,0,0,.8);',
      'color:#F7F0FF;text-align:center;transform:translateY(10px);transition:transform .32s ease}',
      '.giftpop.is-on .giftpop__box{transform:none}',
      '.giftpop__k{margin:0 0 8px;font-size:9.5px;letter-spacing:.32em;color:rgba(240,220,180,.72)}',
      '.giftpop__t{margin:0 0 10px;font-family:var(--serif,serif);font-size:23px;letter-spacing:.14em;color:#FFEFC9}',
      '.giftpop__d{margin:0 0 18px;font-size:13px;line-height:1.95;color:rgba(240,232,255,.8)}',
      '.giftpop__btn{width:100%;padding:11px 0;border-radius:999px;cursor:pointer;',
      'border:1px solid rgba(215,197,164,.5);background:linear-gradient(180deg,rgba(126,94,200,.9),rgba(74,52,140,.9));',
      'color:#FFF8E8;font-size:13px;letter-spacing:.16em}',
      '@media (max-width:900px),(hover:none){.giftpop{backdrop-filter:none;-webkit-backdrop-filter:none;background:rgba(12,7,26,.78)}}'
    ].join('');
    document.head.appendChild(s);
  }

  /* 抢修公告 + 到账说明，合成一个弹窗，避免两次弹窗叠在一起 */
  function popup(n) {
    style();
    var el = document.createElement('div');
    el.className = 'giftpop';
    el.innerHTML =
      '<div class="giftpop__box" role="dialog" aria-modal="true" aria-label="公告">' +
        '<p class="giftpop__k">SIGNAL NOTICE</p>' +
        '<h2 class="giftpop__t">解读通道正在抢修</h2>' +
        '<p class="giftpop__d">' +
          '现在来的人太多了，解读一时挤不进来，我们正在紧急修复。<br><br>' +
          (n > 0
            ? '你的 <b>' + n + ' 次</b>已经放进次数里了，修好之后随时可以用。<br>'
            : '你的 2 次已经在次数里了，修好之后随时可以用。<br>') +
          '谢谢你愿意等。' +
        '</p>' +
        '<button class="giftpop__btn" type="button">我知道了</button>' +
      '</div>';
    document.body.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('is-on'); });
    var btn = el.querySelector('.giftpop__btn');
    function close() {
      el.classList.remove('is-on');
      setTimeout(function () { el.remove(); }, 340);
    }
    btn.addEventListener('click', close);
    el.addEventListener('click', function (e) { if (e.target === el) close(); });
    btn.focus();
  }

  function run() {
    if (busy || !signedIn()) return;
    if (!window.DA_USERCODE || typeof DA_USERCODE.claimAll !== 'function') return;
    if (localStorage.getItem(SEEN_KEY) === '1') return;
    busy = true;
    DA_USERCODE.claimAll().then(function (r) {
      busy = false;
      var added = (r && r.added) || 0;
      /* 公告只弹一次；次数到没到账都弹，因为读者需要知道解读在修 */
      try { localStorage.setItem(SEEN_KEY, '1'); } catch (e) {}
      popup(added);
    }).catch(function () {
      busy = false;
    });
  }

  function boot() {
    /* 登录态可能晚于脚本就绪：先试一次，再挂 onChange */
    setTimeout(run, 1500);
    if (window.DA_AUTH && typeof DA_AUTH.onChange === 'function') {
      DA_AUTH.onChange(function () { setTimeout(run, 600); });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
