/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR — 全站次数胶囊 & 补充次数
   ----------------------------------------------------------------------
   任何页面右上角都能看到剩余次数，点开即补充：
   · 专属编码（登录后可用，付款时备注「编码 + 次数」）
   · 收款码 / 微信号
   · 占卜码兑换
   · 同步到账（把云端已发放的领进本机）
   页面没引次数组件时自己补一份，保证在哪儿都能用。
   ══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  var built = false;

  function loadScript(src) {
    return new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = src; s.async = true; s.onload = resolve; s.onerror = resolve;
      document.head.appendChild(s);
    });
  }

  function ensureParts() {
    var jobs = [];
    if (!window.DA_ACCESS) jobs.push(loadScript('assets/js/da-access.js?v=20261204a'));
    if (!window.DA_USERCODE) jobs.push(loadScript('assets/js/da-usercode.js?v=20261204b'));
    return Promise.all(jobs);
  }

  function left() {
    return window.DA_ACCESS && DA_ACCESS.status ? DA_ACCESS.status().left : 0;
  }

  /* 直接从云端取权威余额写回本机。
     da-access 的 syncCloud 在「有未确认扣费」时会主动跳过，
     结果就是用户换了设备/清了缓存后，本机一直停在旧数字
     （比如明明到账 99 次，页面只显示 9 次）。这里绕开那层保护，
     在用户主动打开次数弹窗时以云端为准。 */
  var lastCloudAt = 0;
  function refreshCloud(force) {
    if (!window.DA_AUTH || typeof DA_AUTH.uid !== 'function' || !DA_AUTH.uid()) return Promise.resolve(null);
    if (!window.DA_ACCESS || typeof DA_ACCESS.setLocal !== 'function') return Promise.resolve(null);
    if (!force && Date.now() - lastCloudAt < 25000) return Promise.resolve(null);
    if (!window.DA_USERCODE || typeof DA_USERCODE.client !== 'function') return Promise.resolve(null);
    var c = null;
    try { c = DA_USERCODE.client(); } catch (e) { c = null; }
    if (!c || !c.database || !c.database.rpc) return Promise.resolve(null);
    lastCloudAt = Date.now();
    return c.database.rpc('da_q_get').then(function (r) {
      var d = r && r.data;
      if (!d || !d.ok) return null;
      DA_ACCESS.setLocal(d.free_left, d.paid_left);
      paint(true);
      return d;
    }).catch(function () { return null; });
  }

  function style() {
    if (document.getElementById('daq-style')) return;
    var s = document.createElement('style');
    s.id = 'daq-style';
    s.textContent = [
      '.daq-pill{position:fixed;top:64px;right:12px;z-index:90;display:inline-flex;align-items:center;gap:5px;',
      'padding:6px 11px;border-radius:999px;cursor:pointer;font-size:11px;letter-spacing:.06em;',
      'color:#FFF6E2;border:1px solid rgba(215,197,164,.42);background:rgba(38,27,64,.82);',
      'box-shadow:0 6px 18px -10px rgba(0,0,0,.8);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}',
      '.daq-pill i{font-style:normal;color:#FFD98E}',
      '.daq-pill span{opacity:.9}',
      '.daq-pill.is-low i{color:#FFB4A8}',
      '@media (max-width:900px),(hover:none){.daq-pill{backdrop-filter:none;-webkit-backdrop-filter:none;background:rgba(38,27,64,.9)}}',
      '.daq{position:fixed;inset:0;z-index:210;display:grid;place-items:center;padding:18px;',
      'background:rgba(10,6,22,.72);opacity:0;transition:opacity .26s ease}',
      '.daq.is-on{opacity:1}',
      '.daq__box{width:min(94vw,368px);max-height:88vh;overflow:auto;padding:22px 20px 18px;border-radius:16px;',
      'background:linear-gradient(168deg,rgba(48,33,78,.99),rgba(24,17,42,.99));',
      'border:1px solid rgba(215,197,164,.4);box-shadow:0 30px 70px -28px rgba(0,0,0,.85);color:#F7F0FF}',
      '.daq__t{margin:0 0 4px;font-family:var(--serif,serif);font-size:18px;letter-spacing:.1em;color:#FFEFC9;text-align:center}',
      '.daq__n{margin:0 0 14px;text-align:center;font-size:12px;color:rgba(240,232,255,.62)}',
      '.daq__sec{margin:0 0 14px;padding:12px 13px;border-radius:11px;background:rgba(255,255,255,.05);',
      'border:1px solid rgba(255,255,255,.08)}',
      '.daq__k{margin:0 0 6px;font-size:10px;letter-spacing:.2em;color:rgba(240,220,180,.7)}',
      '.daq__v{margin:0;font-size:13px;line-height:1.8;color:rgba(247,241,255,.9)}',
      '.daq__code{font-size:16px;letter-spacing:.16em;color:#FFE3A8;word-break:break-all}',
      '.daq__row{display:flex;gap:8px;margin-top:8px}',
      '.daq__in{flex:1;min-width:0;padding:9px 11px;border-radius:9px;font-size:13px;color:#FFF6E2;',
      'background:rgba(0,0,0,.28);border:1px solid rgba(215,197,164,.34)}',
      '.daq__btn{padding:9px 14px;border-radius:9px;cursor:pointer;font-size:12px;letter-spacing:.08em;',
      'color:#FFF8E8;border:1px solid rgba(215,197,164,.46);background:rgba(126,94,200,.72);white-space:nowrap}',
      '.daq__btn:disabled{opacity:.5}',
      '.daq__qr{display:block;width:100%;max-width:190px;margin:8px auto 0;border-radius:10px}',
      '.daq__wechat{margin:6px 0 2px;text-align:center;font-size:22px;letter-spacing:.06em;',
      'color:#FFE3A8;font-weight:600;user-select:all;-webkit-user-select:all;word-break:break-all}',
      '.daq__copy{display:block;width:100%;margin:10px 0 0}',
      '.daq__hint{margin:9px 0 0;font-size:11.5px;line-height:1.8;color:rgba(240,232,255,.6)}',
      '.daq__memo{display:flex;align-items:center;gap:8px;margin:9px 0 0;padding:9px 10px;',
      'border-radius:9px;background:rgba(255,227,168,.1);border:1px dashed rgba(255,227,168,.4)}',
      '.daq__memo span{font-size:10px;letter-spacing:.14em;color:rgba(255,227,168,.75);white-space:nowrap}',
      '.daq__memo b{flex:1;min-width:0;font-size:14px;letter-spacing:.06em;color:#FFE3A8;',
      'word-break:break-all;user-select:all;-webkit-user-select:all}',
      '.daq__memo button{padding:5px 9px;border-radius:7px;cursor:pointer;font-size:11px;',
      'color:#1E1633;background:#F3DFB4;border:0;white-space:nowrap}',
      '.daq__price{display:grid;grid-template-columns:1fr 1fr;gap:6px 10px;margin:2px 0 0}',
      '.daq__price div{display:flex;justify-content:space-between;align-items:baseline;padding:6px 9px;',
      'border-radius:8px;background:rgba(255,255,255,.05);font-size:12px;color:rgba(247,241,255,.82)}',
      '.daq__price b{font-size:13px;color:#FFE3A8;font-weight:600;letter-spacing:.02em}',
      '.daq__per{margin:9px 0 0;font-size:11px;color:rgba(240,232,255,.5);text-align:center}',
      '.daq__schedule{margin:9px 0 0;padding:8px 10px;border-radius:8px;background:rgba(215,197,164,.13);border:1px solid rgba(215,197,164,.4);font-size:11px;line-height:1.7;font-weight:600;color:#F0D9A8;text-align:center}',
      '.daq__story{margin:10px 0 0;padding:9px 10px;border-radius:8px;background:rgba(255,255,255,.04);',
      'border:1px solid rgba(215,197,164,.16);font-size:11px;line-height:1.9;color:rgba(247,241,255,.65);text-align:left}',
      '.daq__price-more span,.daq__price-more b{color:rgba(240,232,255,.45) !important;font-weight:400 !important}',
      '.daq__msg{margin:8px 0 0;font-size:12px;color:#FFD98E;min-height:16px}',
      '.daq__msg.is-err{color:#FFB4A8}',
      '.daq__close{width:100%;margin-top:6px;padding:10px 0;border-radius:999px;cursor:pointer;font-size:13px;',
      'letter-spacing:.14em;color:#F3ECFF;background:transparent;border:1px solid rgba(215,197,164,.3)}',
      '.daq-toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%) translateY(10px);z-index:260;',
      'padding:10px 16px;border-radius:999px;font-size:12.5px;letter-spacing:.04em;color:#1E1633;',
      'background:linear-gradient(180deg,#F7E4BC,#E8CF9E);box-shadow:0 14px 34px -16px rgba(0,0,0,.8);',
      'opacity:0;transition:opacity .25s ease,transform .25s ease;pointer-events:none}',
      '.daq-toast.is-on{opacity:1;transform:translateX(-50%) translateY(0)}'
    ].join('');
    document.head.appendChild(s);
  }

  var lastPainted = -1;
  function paint(force) {
    var el = document.getElementById('daqPill');
    if (!el) return;
    var n = left();
    if (!force && n === lastPainted) return;   /* 数字没变就不动 DOM */
    lastPainted = n;
    el.innerHTML = '<i>✦</i><span>剩余 ' + n + ' 次</span>';
    el.classList.toggle('is-low', n <= 0);
  }

  function open() {
    style();
    var old = document.getElementById('daqModal');
    if (old) old.remove();
    var n = left();
    var el = document.createElement('div');
    el.className = 'daq';
    el.id = 'daqModal';
    el.innerHTML =
      '<div class="daq__box" role="dialog" aria-modal="true" aria-label="剩余次数与补充">' +
        '<h2 class="daq__t">剩余 ' + n + ' 次</h2>' +
        '<p class="daq__n">每 2 轮传讯消耗 1 次 · TA 回几条都不另算 · 抽牌解读每次 1 次</p>' +

        '<div class="daq__sec">' +
          '<p class="daq__k">你的专属编码</p>' +
          '<p class="daq__v daq__code" id="daqCode">读取中…</p>' +
          '<div class="daq__memo" id="daqMemoBox" hidden>' +
            '<span>付款备注</span>' +
            '<b id="daqMemo">—</b>' +
            '<button id="daqMemoCopy" type="button">复制</button>' +
          '</div>' +
          '<p class="daq__hint" id="daqCodeHint">把上面这行原样填进付款备注，核对最快；' +
            '次数那一栏改成你要的档位即可。</p>' +
        '</div>' +

        '<div class="daq__sec">' +
          '<p class="daq__k">价格</p>' +
          '<div class="daq__price">' +
            '<div><span>9 次</span><b>¥9.9</b></div>' +
            '<div><span>35 次</span><b>¥22.9</b></div>' +
            '<div><span>39 次</span><b>¥25.9</b></div>' +
            '<div><span>99 次</span><b>¥49.9</b></div>' +
            '<div><span>199 次</span><b>¥70.9</b></div>' +
            '<div class="daq__price-more"><span>更多档位</span><b>微信问</b></div>' +
          '</div>' +
          '<p class="daq__per">次数可拆分使用：抽牌解读 1 次；每两轮传讯 1 次，回几条都不另算</p>' +
          '<p class="daq__schedule">✦ 小作者每晚 10 点上线，为付费用户充值占卜码，付款后当晚统一到账。</p>' +
          '<p class="daq__story">这个小站是小作者一个人慢慢搭起来的。每一张牌面、每一次回应、每一个你看到的小细节，都是很多个晚上一点点磨出来的。没有团队，也没有谁在背后帮忙，只有她反复想着，怎么让它更像一个真正能接住你的地方。<br>你收到的每一个回答，都不是随便凑出来的。她希望它认真、温柔，也希望它在你需要的时候，刚好说中那一句。<br>所以每一次支持，她都认真记着。谢谢你愿意留在这里 ✦</p>' +
        '</div>' +

        '<div class="daq__sec">' +
          '<p class="daq__k">方式一 · 扫码支付</p>' +
          '<p class="daq__v" id="daqPay">扫下面这个码，备注「你的编码 + 次数」</p>' +
          '<img class="daq__qr" id="daqQr" alt="收款码" src="/assets/media/pay-qr.webp?v=20261129A">' +
        '</div>' +

        '<div class="daq__sec">' +
          '<p class="daq__k">方式二 · 加小作者微信转账</p>' +
          '<p class="daq__wechat" id="daqWechat">liangyefei12345678</p>' +
          '<button class="daq__btn daq__copy" id="daqCopy" type="button">复制微信号</button>' +
          '<p class="daq__hint">不加码也没关系：加上面这个微信，转账时备注写上面那行，' +
            '她会回你一串占卜码，回来这里兑换就行。</p>' +
        '</div>' +

        '<div class="daq__sec">' +
          '<p class="daq__k">已有占卜码</p>' +
          '<div class="daq__row">' +
            '<input class="daq__in" id="daqInput" placeholder="输入占卜码" autocomplete="off">' +
            '<button class="daq__btn" id="daqRedeem" type="button">兑换</button>' +
          '</div>' +
          '<p class="daq__msg" id="daqMsg"></p>' +
        '</div>' +

        '<button class="daq__btn" id="daqSync" type="button" style="width:100%;margin-bottom:8px">同步已发放的次数</button>' +
        '<button class="daq__close" id="daqClose" type="button">关闭</button>' +
      '</div>';
    document.body.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('is-on'); });

    /* 打开弹窗就先向云端要一次真实余额，别让用户盯着一个旧数字。 */
    refreshCloud(true).then(function (d) {
      if (!d) return;
      var t = el.querySelector('.daq__t');
      if (t) t.textContent = '剩余 ' + left() + ' 次';
    });

    function close() {
      el.classList.remove('is-on');
      setTimeout(function () { el.remove(); }, 260);
    }
    el.addEventListener('click', function (e) { if (e.target === el) close(); });
    el.querySelector('#daqClose').addEventListener('click', close);

    /* 编码 */
    var codeEl = el.querySelector('#daqCode');
    var hintEl = el.querySelector('#daqCodeHint');
    ensureParts().then(function () {
      if (!window.DA_USERCODE) { codeEl.textContent = '组件未加载'; return; }
      if (!DA_USERCODE.signedIn()) {
        codeEl.textContent = '点亮通行证后生成';
        hintEl.textContent = '登录后每人一个专属编码，付款备注它即可到账';
        return;
      }
      Promise.resolve(DA_USERCODE.ensureCode ? DA_USERCODE.ensureCode() : DA_USERCODE.myCode())
        .then(function (c) {
          codeEl.textContent = c ? DA_USERCODE.pretty(c) : '暂时取不到，稍后再试';
          if (!c) return;
          var memoBox = el.querySelector('#daqMemoBox');
          var memoEl = el.querySelector('#daqMemo');
          var memoBtn = el.querySelector('#daqMemoCopy');
          var memo = DA_USERCODE.pretty(c) + ' + 9次';
          memoEl.textContent = memo;
          memoBox.hidden = false;
          memoBtn.addEventListener('click', function () {
            var done = function () {
              memoBtn.textContent = '已复制';
              setTimeout(function () { memoBtn.textContent = '复制'; }, 1600);
            };
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(memo).then(done).catch(fb);
            } else fb();
            function fb() {
              var t = document.createElement('textarea');
              t.value = memo; t.style.position = 'fixed'; t.style.opacity = '0';
              document.body.appendChild(t); t.select();
              try { document.execCommand('copy'); done(); } catch (e) { memoBtn.textContent = '长按复制'; }
              t.remove();
            }
          });
        }).catch(function () { codeEl.textContent = '暂时取不到，稍后再试'; });

      /* 收款方式 */
      var payEl = el.querySelector('#daqPay');
      var qrEl = el.querySelector('#daqQr');
      var wxEl = el.querySelector('#daqWechat');
      var copyBtn = el.querySelector('#daqCopy');
      DA_USERCODE.payConfig().then(function (p) {
        var wx = p.wechat || '';
        payEl.textContent = wx ? '扫下面这个码，备注「编码 + 次数」' : '扫码后会核对你的编码';
        /* 云端返回了才换，返回空就保留页面上已经显示的兜底图 */
        if (p.qr) qrEl.src = p.qr;
        qrEl.hidden = false;
        if (wxEl && wx) wxEl.textContent = wx;
        if (copyBtn) {
          copyBtn.addEventListener('click', function () {
            var done = function () {
              copyBtn.textContent = '已复制';
              setTimeout(function () { copyBtn.textContent = '复制微信号'; }, 1600);
            };
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(wx).then(done).catch(fallback);
            } else fallback();
            function fallback() {
              var t = document.createElement('textarea');
              t.value = wx; t.style.position = 'fixed'; t.style.opacity = '0';
              document.body.appendChild(t); t.select();
              try { document.execCommand('copy'); done(); } catch (e) { copyBtn.textContent = '长按上方号码复制'; }
              t.remove();
            }
          });
        }
      }).catch(function () {
        /* 拉不到就保持兜底的二维码和微信号，不要把已经能用的界面改成错误提示 */
      });
    });

    /* 兑换 */
    var btn = el.querySelector('#daqRedeem');
    var msg = el.querySelector('#daqMsg');
    btn.addEventListener('click', function () {
      var v = el.querySelector('#daqInput').value.trim();
      if (!v) { msg.className = 'daq__msg is-err'; msg.textContent = '先输入占卜码'; return; }
      btn.disabled = true;
      msg.className = 'daq__msg';
      msg.textContent = '正在验证…';
      var r = window.DA_ACCESS ? DA_ACCESS.redeem(v) : { ok: false, reason: 'NO_ACCESS' };
      if (r && r.ok) {
        msg.textContent = '兑换成功，加了 ' + r.uses + ' 次，现在剩 ' + r.left + ' 次';
        el.querySelector('#daqInput').value = '';
        paint();
        el.querySelector('.daq__t').textContent = '剩余 ' + left() + ' 次';
      } else {
        msg.className = 'daq__msg is-err';
        msg.textContent = (window.DA_ACCESS && DA_ACCESS.message) ? DA_ACCESS.message(r || {}) : '占卜码无效';
      }
      btn.disabled = false;
    });

    /* 同步到账 */
    var sync = el.querySelector('#daqSync');
    sync.addEventListener('click', function () {
      if (!window.DA_USERCODE) return;
      sync.disabled = true;
      msg.className = 'daq__msg';
      msg.textContent = '正在同步…';
      DA_USERCODE.claimAll().then(function (r) {
        sync.disabled = false;
        if (r && r.added > 0) {
          msg.textContent = '到账 ' + r.added + ' 次，现在剩 ' + left() + ' 次';
          paint();
          el.querySelector('.daq__t').textContent = '剩余 ' + left() + ' 次';
        } else if (r && r.reason === 'SIGN_IN_REQUIRED') {
          msg.className = 'daq__msg is-err';
          msg.textContent = '先点亮通行证，才能同步到账';
        } else {
          msg.textContent = '没有待领取的次数';
        }
      }).catch(function () {
        sync.disabled = false;
        msg.className = 'daq__msg is-err';
        msg.textContent = '同步失败，稍后再试';
      });
    });
  }


  function toast(text) {
    var el = document.createElement('div');
    el.className = 'daq-toast';
    el.textContent = text;
    document.body.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('is-on'); });
    setTimeout(function () {
      el.classList.remove('is-on');
      setTimeout(function () { el.remove(); }, 300);
    }, 2600);
  }

  /* 付款后用户往往停在页面上不动，靠开页面领取会等很久。
     这里每 45 秒看一眼有没有新到账，有就直接领掉并提示一句。 */
  var lastCheck = 0;
  function autoClaim() {
    if (document.hidden) return;
    if (!window.DA_AUTH || typeof DA_AUTH.uid !== 'function' || !DA_AUTH.uid()) return;
    if (!window.DA_USERCODE || typeof DA_USERCODE.claimAll !== 'function') return;
    var now = Date.now();
    if (now - lastCheck < 40000) return;
    lastCheck = now;
    DA_USERCODE.claimAll().then(function (r) {
      var added = (r && r.added) || 0;
      if (added <= 0) return;
      /* claimAll 已等云端写入完成，这里再对账一次，拿到权威余额后刷新，
         防止本机显示的数字和云端不一致。 */
      var done = function () {
        paint(true);
        toast('已到账 ' + added + ' 次');
        var modal = document.getElementById('daqModal');
        if (modal) {
          var t = modal.querySelector('.daq__t');
          if (t) t.textContent = '剩余 ' + left() + ' 次';
        }
      };
      if (window.DA_ACCESS && typeof DA_ACCESS.syncCloud === 'function') {
        return DA_ACCESS.syncCloud().then(done).catch(done);
      }
      done();
    }).catch(function () {});
  }

  function build() {
    if (built || !document.body) return;
    built = true;
    style();
    var pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'daqPill';
    pill.className = 'daq-pill';
    pill.setAttribute('aria-label', '剩余次数与补充');
    document.body.appendChild(pill);
    pill.addEventListener('click', open);
    paint();

    /* 登录态是异步落定的（SDK 要读存储、可能还要刷 token）。
       原来只在 DOMContentLoaded 那一刻查一次 uid()，经常查到空的，
       于是整页都按「未登录」显示，次数也只留在本机 —— 用户看到
       「登录没了但次数还在」。现在以通行证 init 完成为准，并在每次
       登录态变化时重新对账。 */
    var lastAuth = null;
    function onAuthChange() {
      var signedIn = !!(window.DA_AUTH && typeof DA_AUTH.uid === 'function' && DA_AUTH.uid());
      if (signedIn === lastAuth) return;
      lastAuth = signedIn;
      var synced = Promise.resolve();
      if (signedIn && window.DA_ACCESS && typeof DA_ACCESS.syncCloud === 'function') {
        synced = DA_ACCESS.syncCloud().catch(function () {});
      }
      ensureParts().then(function () {
        return synced;
      }).then(function () {
        paint(true);
        /* 对账完成后立刻领取一次，不再等 6 秒——
           用户经常开完页面就切走，延迟领取会让他们永远收不到。 */
        if (signedIn) {
          refreshCloud(true);
          setTimeout(autoClaim, 300);
        }
      });
    }
    document.addEventListener('da:authchange', onAuthChange);
    var authP = (window.DA_AUTH && typeof DA_AUTH.init === 'function')
      ? DA_AUTH.init().catch(function () { return null; })
      : Promise.resolve(null);
    authP.then(onAuthChange);

    /* 收款码提前下载：等用户点开付款弹窗再去 RPC + 拉图，弱网下要好几秒。
       缓存里的地址优先，没有就用当前配置的兜底地址。 */
    setTimeout(function () {
      try {
        var url = '/assets/media/pay-qr.webp?v=20261129A';
        var c = JSON.parse(localStorage.getItem('DA_PAY_CONFIG_CACHE') || 'null');
        if (c && c.qr) url = c.qr;
        var img = new Image();
        img.decoding = 'async';
        img.src = url;
      } catch (e) {}
      /* 顺手把收款配置预热到缓存，等用户点开付款弹窗时就是现成的 */
      ensureParts().then(function () {
        if (window.DA_USERCODE && typeof DA_USERCODE.payConfig === 'function') {
          Promise.resolve(DA_USERCODE.payConfig()).catch(function () {});
        }
      });
    }, 1200);

    /* 兑换/领取之后刷新一次，避免长期停在旧数字 */
    setInterval(function () { paint(); }, 4000);
    setInterval(autoClaim, 45000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { autoClaim(); refreshCloud(); }
    });
    window.addEventListener('focus', function () { autoClaim(); refreshCloud(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
