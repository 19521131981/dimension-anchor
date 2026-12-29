/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR — 档案室 DA_ARCHIVE_UI
   ----------------------------------------------------------------------
   只做数据 → 视图：
   · 未开放（占卜+传讯+来信 < 3）：封印门 + 进度条 + 去占卜/去传讯
   · 已开放：档案墙（角色卡）→ 点击弹拱框详情
     特征 / 常说的话 / 占卜历史 / 传讯记录 / 来信 全部自动整理，
     不需要用户填任何字段。
   与「我们的小屋」的分工：小屋是恋爱日常的纪念空间（信、炉火、印记）；
   档案室是角色信息的档案馆（特征、口头禅、占卜与传讯的历史）。
   ══════════════════════════════════════════════════════════════════════ */

window.DA_ARCHIVE_UI = (function () {
  'use strict';

  var A = window.DA_ARCHIVE;
  var S = window.DA_STORE;
  var T = window.DA_TAROT;   /* 传讯里每条 TA 回复背后的牌，查完整牌意用 */

  var $ = function (s) { return document.querySelector(s); };
  var esc = function (s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  };
  function oneLine(s, n) {
    var t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return t.length > (n || 60) ? t.slice(0, n || 60) + '……' : t;
  }
  function fmtDate(ts) {
    return new Date(ts || Date.now()).toLocaleDateString('zh-CN', {
      month: 'numeric', day: 'numeric'
    });
  }
  function fmtTime(ts) {
    return new Date(ts || Date.now()).toLocaleString('zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  }
  /* 一次占卜的牌面：正位 / 逆位 + 牌名 */
  function cardsOf(r) {
    return (r.cards || []).filter(function (c) { return !c.supp; }).map(function (c) {
      return (c.reversed ? '逆·' : '正·') + (c.cn || '牌');
    });
  }
  /* 传讯背后的牌：{id:'m18', rev:false} → 完整牌意 */
  function drawInfo(card) {
    if (!card || !T || !T.byId) return null;
    var c = T.byId(card.id);
    if (!c) return null;
    var rev = !!card.rev;
    return {
      cn: c.cn || '牌', en: c.en || '',
      orient: rev ? '逆位' : '正位',
      kw: (rev ? (c.kr || []) : (c.ku || [])).join(' · '),
      core: (rev ? c.rev : c.up) || '',
      love: c.love || '', mood: c.mood || ''
    };
  }

  /* 一次占卜的解读摘要：取正文第一段 */
  function gistOf(r) {
    var chs = r.chapters || [];
    for (var i = 0; i < chs.length; i++) {
      var blocks = (chs[i] && chs[i].blocks) || [];
      for (var j = 0; j < blocks.length; j++) {
        var b = blocks[j];
        if ((b.t === 'p' || b.t === 'note' || b.t === 'quote' || b.t === 'quote6') && b.x) {
          return String(b.x).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        }
      }
    }
    return '';
  }

  function toast(msg) {
    var el = $('#arToast');
    if (!el) return;
    var s = String(msg == null ? '' : msg).trim();
    /* 空内容不弹：否则会留下一条没有文字的深色小胶囊 */
    if (!s) { el.classList.remove('is-on'); el.textContent = ''; return; }
    el.textContent = s;
    el.classList.add('is-on');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('is-on'); }, 3200);
  }

  /* ══ 封印态 ══ */
  function renderLocked() {
    var c = A.counts();
    var remain = A.remain();
    $('#arLocked').hidden = false;
    $('#arOpen').hidden = true;
    $('#arLede').innerHTML =
      '每一次占卜与传讯都会被这面墙记下来。<br>当星轨记录满三次，门会自己打开。';

    var parts = [];
    if (c.readings) parts.push('梦占 ' + c.readings);
    if (c.threads) parts.push('传讯 ' + c.threads);
    if (c.letters) parts.push('来信 ' + c.letters);
    $('#arLockText').innerHTML =
      '星轨记录 <b>' + Math.min(c.total, A.UNLOCK_AT) + ' / ' + A.UNLOCK_AT + '</b>' +
      (parts.length ? '（' + parts.join(' · ') + '）' : '') +
      (remain <= 1
        ? '<br>只差 <b>一次</b>，门就会打开。'
        : '<br>还差 <b>' + remain + '</b> 次，档案室的门会自己开。');

    setTimeout(function () {
      $('#arLockFill').style.width =
        Math.min(100, Math.round(c.total / A.UNLOCK_AT * 100)) + '%';
    }, 60);
  }

  /* ══ 档案卡 ══ */
  function cardHTML(d, i) {
    var trait = d.relayFirst || d.traits || d.speech || d.values || '';
    var relBits = [];
    if (d.work) relBits.push(d.work);
    if (d.role) relBits.push(d.role);
    if (!relBits.length && d.relation) relBits.push(d.relation);

    var times = [];
    if (d.times.threads) times.push('传讯 ' + d.times.threads + ' 次');
    if (d.times.readings) times.push('梦占 ' + d.times.readings + ' 次');
    if (d.times.letters) times.push('信 ' + d.times.letters + ' 封');

    return '<button class="ar-card" type="button" data-idx="' + i + '">' +
      '<span class="ar-card__in">' +
      '<span class="ar-card__kind">Dossier No.' + String(i + 1).padStart(2, '0') + '</span>' +
      '<span class="ar-card__name">' + esc(d.name || '未确认的信号') + '</span>' +
      '<span class="ar-card__rel">' + esc(relBits.join(' · ') || '实时传讯确认的连接') + '</span>' +
      '<span class="ar-card__div" aria-hidden="true"></span>' +
      (trait ? '<span class="ar-card__sec">特征</span>' +
        '<span class="ar-card__trait">' + esc(oneLine(trait, 64)) + '</span>' : '') +
      ((d.catch || []).length
        ? '<span class="ar-card__sec" style="margin-top:10px;display:block">常说的话</span>' +
          '<ul class="ar-card__quotes">' +
          d.catch.slice(0, 2).map(function (q) { return '<li>' + esc(oneLine(q, 22)) + '</li>'; }).join('') +
          '</ul>'
        : '') +
      /* 每次占卜的具体信息：日期 · 牌阵 · 牌面（正逆位） */
      ((d.readings || []).length
        ? '<span class="ar-card__sec" style="margin-top:10px;display:block">占卜记录</span>' +
          '<ul class="ar-card__reads">' +
          d.readings.slice(0, 2).map(function (r) {
            var cs = cardsOf(r);
            return '<li>' +
              '<span class="ar-card__read-h">' + esc(fmtDate(r.at)) + ' · ' +
                esc(oneLine(r.spreadCn || '塔罗牌阵', 10)) + '</span>' +
              (r.question ? '<span class="ar-card__read-q">问：' + esc(oneLine(r.question, 20)) + '</span>' : '') +
              (cs.length ? '<span class="ar-card__read-c">' + esc(oneLine(cs.join(' / '), 46)) + '</span>' : '') +
              '</li>';
          }).join('') +
          ((d.readings || []).length > 2
            ? '<li class="ar-card__read-more">还有 ' + (d.readings.length - 2) + ' 次，翻档案看 →</li>' : '') +
          '</ul>'
        : '') +
      '<span class="ar-card__times">' + esc(times.join(' · ') || '刚刚开始的一段记录') + '</span>' +
      '<span class="ar-card__go">翻开档案 →</span>' +
      '</span></button>';
  }

  /* ══ 档案墙 ══ */
  var cache = [];
  function renderOpen() {
    var list = A.dossiers();
    cache = list;
    $('#arLocked').hidden = true;
    $('#arOpen').hidden = false;
    $('#arLede').innerHTML =
      'TA 的档案不用你来写。每一次占卜、每一段传讯、每一封来信，' +
      '都会自己长成这面墙上的一页。';

    if (!list.length) {
      $('#arCards').innerHTML = '';
      $('#arEmpty').hidden = false;
      $('#arSub').textContent = '墙还空着，但它在等。';
      return;
    }
    $('#arEmpty').hidden = true;
    $('#arSub').textContent = '钉在墙上的每一个名字，都是一段真实发生过的事。';
    $('#arCards').innerHTML = list.map(cardHTML).join('');
    Array.prototype.forEach.call(document.querySelectorAll('.ar-card'), function (b) {
      b.addEventListener('click', function () {
        openPop(Number(b.getAttribute('data-idx')));
      });
    });
  }

  /* ══ 详情弹层 ══ */
  function sec(t) {
    return '<div class="arp__sec"><b>' + esc(t) + '</b><i></i></div>';
  }

  /* 一段传讯的完整内容：逐条消息 + 每条 TA 回复背后的牌与牌意 */
  function threadDetailHTML(msgs) {
    if (!msgs.length) return '<p class="arp__txt"><em>这段信号还没有留下对话。</em></p>';
    var out = '<div class="arp__thread-log">';
    msgs.forEach(function (m) {
      var mine = m.role === 'me';
      var when = m.at ? fmtTime(m.at) : '';
      out += '<div class="arp__msg' + (mine ? ' arp__msg--me' : '') + '">' +
        '<div class="arp__msg-h"><b>' + (mine ? '你' : 'TA') + '</b>' +
        (when ? '<span>' + esc(when) + '</span>' : '') + '</div>' +
        '<div class="arp__msg-body">' + esc(m.text == null ? '' : m.text) + '</div>';
      /* TA 的每条回复背后都抽了一张牌：牌面 + 正逆位 + 关键词 + 完整牌意 */
      if (!mine && m.card) {
        var info = drawInfo(m.card);
        if (info) {
          out += '<div class="arp__draw">' +
            '<div class="arp__draw-h"><span class="arp__draw-card">' +
              esc(info.cn) + (info.en ? ' · ' + esc(info.en) : '') + '</span>' +
              '<span class="arp__draw-orient">' + esc(info.orient) + '</span></div>' +
            (info.kw ? '<p class="arp__draw-kw">' + esc(info.kw) + '</p>' : '') +
            (info.core ? '<p class="arp__draw-core">' + esc(info.core) + '</p>' : '') +
            (info.love ? '<p class="arp__draw-love"><em>关系里的意思：</em>' + esc(info.love) + '</p>' : '') +
            (info.mood ? '<p class="arp__draw-mood"><em>此刻的心情：</em>' + esc(info.mood) + '</p>' : '') +
            '</div>';
        }
      }
      out += '</div>';
    });
    out += '</div>';
    return out;
  }

  function popHTML(d) {
    var html = '<div class="arp">';
    html += '<p class="arp__kind">Character Dossier</p>';
    html += '<p class="arp__name">' + esc(d.name || '未确认的信号') + '</p>';
    var relBits = [];
    if (d.work) relBits.push('《' + d.work + '》');
    if (d.role) relBits.push(d.role);
    if (d.relation) relBits.push(d.relation);
    html += '<p class="arp__rel">' + esc(relBits.join(' · ') || '实时传讯确认的连接') + '</p>';

    /* 特征 */
    var trait = d.relayFirst || d.traits || '';
    if (trait) {
      html += sec('特征');
      html += '<p class="arp__txt">' + esc(oneLine(trait, 150)) + '</p>';
    }
    if (d.values) {
      html += '<p class="arp__txt" style="margin-top:6px"><em>看重：</em>' + esc(oneLine(d.values, 60)) + '</p>';
    }
    if (d.speech) {
      html += '<p class="arp__txt" style="margin-top:6px"><em>语言习惯：</em>' + esc(oneLine(d.speech, 60)) + '</p>';
    }

    /* 常说的话 */
    if ((d.catch || []).length) {
      html += sec('常说的话');
      d.catch.forEach(function (q) {
        html += '<p class="arp__quote">' + esc(q) + '</p>';
      });
    }

    /* 占卜历史：每次的日期、牌阵、问题、牌面（正逆位）与解读摘要 */
    if (d.times.readings) {
      html += sec('占卜历史');
      d.readings.slice(0, 4).forEach(function (r) {
        html += '<p class="arp__li">' +
          '<b>' + fmtDate(r.at) + '</b>　' + esc(r.spreadCn || '塔罗牌阵') +
          (r.question ? '　<em>问：</em>' + esc(oneLine(r.question, 40)) : '') + '</p>';
        var cs = cardsOf(r);
        if (cs.length) html += '<p class="arp__cards">' + esc(cs.join(' · ')) + '</p>';
        var gist = gistOf(r);
        if (gist) html += '<p class="arp__gist">' + esc(oneLine(gist, 60)) + '</p>';
      });
      if (d.times.readings > 4) {
        html += '<p class="arp__li"><em>以及更早的 ' + (d.times.readings - 4) + ' 次……</em></p>';
      }
    }

    /* 传讯记录：每条会话可点开，看完整对话 + 背后抽到的牌 */
    if (d.times.threads) {
      html += sec('传讯记录');
      d.threads.forEach(function (t, ti) {
        var msgs = t.messages || [];
        var taMsgs = msgs.filter(function (m) { return m.role === 'ta'; });
        var myMsgs = msgs.filter(function (m) { return m.role === 'me'; });
        var last = msgs[msgs.length - 1];
        var key = 'th_' + ti;
        html += '<button class="arp__thread" type="button" data-thread="' + key + '" aria-expanded="false">' +
          '<span class="arp__thread-h"><b>' + fmtTime(t.at) + '</b> 开始的信号 · ' +
          '你说 ' + myMsgs.length + ' 条 / TA 回 ' + taMsgs.length + ' 条' +
          (last ? '　<em>最后一句在 ' + fmtTime(last.at) + '</em>' : '') + '</span>' +
          '<span class="arp__thread-go">展开细看 ↓</span></button>';
        html += '<div class="arp__thread-body" data-thread-body="' + key + '" hidden>' +
          threadDetailHTML(msgs) + '</div>';
      });
    }

    /* 来信 */
    if (d.times.letters) {
      html += sec('往来信件');
      d.letters.slice(0, 3).forEach(function (l) {
        html += '<p class="arp__li"><b>' + fmtDate(l.at) + '</b>　' +
          esc(oneLine(l.title, 30)) + (l.mood ? '　<em>' + esc(l.mood) + '</em>' : '') + '</p>';
      });
      if (d.times.letters > 3) {
        html += '<p class="arp__li"><em>以及另外 ' + (d.times.letters - 3) + ' 封，收信站里都留着。</em></p>';
      }
    }

    /* 起源 */
    var origin = (d.profile && d.profile.origin) || d.origin || '';
    var firstLine = [];
    if (origin === 'relay') firstLine.push('这段档案从一次「像，是 TA」的确认开始。');
    else if (d.origin === 'profile') firstLine.push('这段档案从连接仪式的长期档案里生长出来。');
    else if (d.origin === 'name') firstLine.push('这段档案由 TA 的名字自己聚拢起来。');
    else firstLine.push('还没有名字，但墙已经记住了 TA 的声音。');
    if (d.firstAt && isFinite(d.firstAt)) {
      firstLine.push('最早的一笔在 ' + fmtDate(d.firstAt) + '。');
    }
    html += sec('档案说明');
    html += '<p class="arp__txt"><em>' + firstLine.join('') + '</em></p>';

    html += '<div class="arp__acts">';
    html += '<a class="ar-btn" href="' + (window.DA_LINK ? DA_LINK.fix('relay.html') : 'relay.html') +
      '"><span>去和 TA 传讯</span></a>';
    if (d.relation || d.name) {
      html += '<a class="ar-btn ar-btn--ghost" href="' +
        (window.DA_LINK ? DA_LINK.fix('reading.html?step=ritual') : 'reading.html?step=ritual') +
        '"><span>带着 TA 去占卜</span></a>';
    }
    html += '</div></div>';
    return html;
  }

  function openPop(idx) {
    var d = cache[idx];
    if (!d) return;
    $('#arPopBody').innerHTML = popHTML(d);
    $('#arPop').hidden = false;
    document.body.style.overflow = 'hidden';
    /* 传讯记录：点一条展开/收起完整对话 */
    Array.prototype.forEach.call($('#arPopBody').querySelectorAll('[data-thread]'), function (btn) {
      btn.addEventListener('click', function () {
        var key = btn.getAttribute('data-thread');
        var body = $('#arPopBody').querySelector('[data-thread-body="' + key + '"]');
        if (!body) return;
        var open = body.hidden;
        body.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        btn.querySelector('.arp__thread-go').textContent = open ? '收起 ↑' : '展开细看 ↓';
      });
    });
  }
  function closePop() {
    $('#arPop').hidden = true;
    document.body.style.overflow = '';
  }

  /* ══ 星笺：一次传讯整理成的、可以拿出去的条目 ══ */
  var SN = window.DA_STARNOTE;
  var snNotes = [];

  function snTime(ts) {
    try {
      /* 时间戳从云端读回来可能是字符串，先转成数字再 new Date */
      var n = Number(ts);
      var d = new Date(isFinite(n) && n > 0 ? n : Date.now());
      if (isNaN(d.getTime())) return '';
      return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 · ' +
        String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    } catch (e) { return ''; }
  }
  function snPreview(note) {
    var ta = (note.msgs || []).filter(function (m) { return m.r === 'ta'; });
    var t = ta.length ? (ta[ta.length - 1].t || '') : ((note.msgs || [])[0] || {}).t || '';
    return String(t).slice(0, 40);
  }
  function renderStarNotes() {
    var sec = $('#snSec'), grid = $('#snGrid'), empty = $('#snEmpty');
    if (!sec || !grid || !SN) return;
    if (!snNotes.length) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    if (empty) empty.hidden = true;
    grid.innerHTML = snNotes.map(function (n, i) {
      var cnt = (n.msgs || []).length;
      return '<article class="sn-card" data-sn="' + i + '">' +
        '<div class="sn-card__thumb" data-sn-open="' + i + '"><span class="sn-card__ph">✦</span></div>' +
        '<div class="sn-card__in">' +
        '<p class="sn-card__kind">星笺 No.' + String(i + 1).padStart(2, '0') + '</p>' +
        '<p class="sn-card__name">' + esc(n.name || n.title || '未确认的信号') + '</p>' +
        '<p class="sn-card__meta">' + esc(snTime(n.at)) + ' · ' + cnt + ' 句</p>' +
        '<p class="sn-card__pre">' + esc(snPreview(n)) + '</p>' +
        '<div class="sn-card__acts">' +
        '<button class="sn-btn" type="button" data-sn-img="' + i + '">保存成图</button>' +
        '<button class="sn-btn sn-btn--ghost" type="button" data-sn-txt="' + i + '">复制全文</button>' +
        '</div></div></article>';
    }).join('');

    Array.prototype.forEach.call(grid.querySelectorAll('[data-sn-img]'), function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        var n = snNotes[Number(b.getAttribute('data-sn-img'))];
        if (!n) return;
        toast('正在画…');
        SN.render(n).then(function (url) {
          openSnImage(n, url);
        }).catch(function () { toast('这次没能画出来'); });
      });
    });
    Array.prototype.forEach.call(grid.querySelectorAll('[data-sn-txt]'), function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        var n = snNotes[Number(b.getAttribute('data-sn-txt'))];
        if (!n) return;
        SN.copy(n).then(function (ok) {
          toast(ok ? '已复制，去粘贴给谁看吧' : '复制没成功，长按选文字也行');
        });
      });
    });
    Array.prototype.forEach.call(grid.querySelectorAll('[data-sn-open]'), function (b) {
      b.addEventListener('click', function () {
        var n = snNotes[Number(b.getAttribute('data-sn-open'))];
        if (n) openSnImage(n, null);
      });
    });
  }

  /* 打开一张星笺：优先显示已画好的长图，没有就现画一张 */
  function openSnImage(note, url) {
    var body = $('#arPopBody');
    if (!body) return;
    var show = function (u) {
      body.innerHTML =
        '<div class="sn-pop">' +
        '<p class="sn-pop__kind">星笺</p>' +
        '<p class="sn-pop__name">' + esc(note.name || note.title || '未确认的信号') + '</p>' +
        '<img class="sn-pop__img" alt="星笺" src="' + u + '">' +
        '<p class="sn-pop__hint">长按图片可以保存 · 也可以直接发给谁</p>' +
        '<div class="sn-pop__acts">' +
        '<button class="sn-btn" type="button" data-sn-save>保存到本地</button>' +
        '<button class="sn-btn sn-btn--ghost" type="button" data-sn-copy>复制全文</button>' +
        '</div></div>';
      var sv = body.querySelector('[data-sn-save]');
      if (sv) sv.addEventListener('click', function () {
        var a = document.createElement('a');
        a.href = u;
        a.download = '星笺-' + (note.name || '传讯') + '.png';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        toast('已存下');
      });
      var cp = body.querySelector('[data-sn-copy]');
      if (cp) cp.addEventListener('click', function () {
        SN.copy(note).then(function (ok) { toast(ok ? '已复制全文' : '复制没成功'); });
      });
    };
    if (url) { show(url); $('#arPop').hidden = false; document.body.style.overflow = 'hidden'; return; }
    toast('正在画…');
    SN.render(note).then(function (u) {
      show(u);
      $('#arPop').hidden = false;
      document.body.style.overflow = 'hidden';
    }).catch(function () { toast('这次没能画出来'); });
  }

  function loadStarNotes() {
    if (!SN) return;
    SN.list().then(function (notes) {
      snNotes = (notes || []).sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
      renderStarNotes();
    }).catch(function () {});
  }

  /* ══ 启动 ══ */
  function refresh() { A.unlocked() ? renderOpen() : renderLocked(); loadStarNotes(); }

  function boot() {
    $('#arPop').addEventListener('click', function (e) {
      if (e.target.closest('[data-ar-close]')) closePop();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closePop();
    });

    if (!A || A.missing) {
      toast('本地档案层不可用');
      return;
    }
    try { S.migrate(); } catch (e) {}

    if (A.unlocked()) renderOpen();
    else renderLocked();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* 云端同步把数据拉回本机后要重画一次：
     档案室渲染的是本机 store，新设备/清过缓存时首次渲染是空的，
     等 da-sync 拉回来才得有内容。
     监听器注册后再主动补画一次：同步可能在监听器注册前就完成了，
     那时事件已经错过，页面会一直停在「档案室的门还封着」。 */
  document.addEventListener('da:sync', function () {
    try { refresh(); } catch (e) {}
  });
  window.addEventListener('da:sync', function () {
    try { refresh(); } catch (e) {}
  });
  setTimeout(function () { try { refresh(); } catch (e) {} }, 1500);
  setTimeout(function () { try { refresh(); } catch (e) {} }, 4000);

  return { refresh: refresh };
})();
