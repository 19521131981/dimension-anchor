/* DIMENSION ANCHOR · 星笺
   ------------------------------------------------------------------
   把一段传讯整理成「可以拿出去的条目」：
     · 一次传讯结束（TA 回完话）→ 自动生成一张星笺
     · 星笺存在云端 da_star_notes（换设备也在）
     · 档案室新增「星笺」板块，一张张钉在那里
     · 每张星笺可单独打开、复制全文、保存成图片分享

   写这一份的理由：传讯记录原本只是「档案室里的一个条目」，
   拿不出来。把一次完整的对话抽出来做成独立的一页，
   它才是一件能带走的东西。
*/
(function () {
  'use strict';

  var S = function () { return window.DA_STORE || null; };

  function authed() {
    try {
      var au = window.DA_AUTH;
      return !!(au && au.uid && au.uid());
    } catch (e) { return false; }
  }
  function client() {
    try {
      var au = window.DA_AUTH;
      return (au && au.client) ? au.client() : null;
    } catch (e) { return null; }
  }

  function nid(p) {
    return (p || 'sn') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  /* ── 从一次传讯抽出星笺内容 ──────────────────────────────
     messages 是 [{role:'me'|'ta'|'nudge', text, card, at}] */
  function compose(thread) {
    if (!thread || !thread.id) return null;
    var msgs = (thread.messages || []).filter(function (m) {
      return m && (m.role === 'me' || m.role === 'ta') && m.text;
    });
    if (msgs.length < 2) return null;   /* 至少一来一回才成一段对话 */
    var me = msgs.filter(function (m) { return m.role === 'me'; });
    var ta = msgs.filter(function (m) { return m.role === 'ta'; });
    if (!me.length || !ta.length) return null;

    return {
      id: nid('sn'),
      threadId: thread.id,
      title: thread.title || '一段未命名的信号',
      name: (thread.link && thread.link.subjectName) || '',
      relation: (thread.link && thread.link.relation) || '实时传讯',
      msgs: msgs.map(function (m) {
        return {
          r: m.role === 'me' ? 'me' : 'ta',
          t: String(m.text || ''),
          c: m.card || null,
          at: m.at || 0
        };
      }),
      at: Date.now()
    };
  }

  /* ── 存到云端 ──────────────────────────────────────────── */
  function save(note) {
    var c = client();
    if (!c || !c.database || !note) return Promise.resolve(null);
    var row = {
      id: note.id,
      thread_id: note.threadId || '',
      payload: note,
      at: note.at || Date.now()
    };
    return c.database.from('da_star_notes').insert(row, { ignoreDuplicates: true, onConflict: 'id' }).select()
      .then(function (r) {
        if (r && r.error) throw new Error(r.error.message || '保存失败');
        return note;
      })
      .catch(function () { return null; });   /* 存不进去也别打扰用户 */
  }

  /* ── 读云端的星笺 ──────────────────────────────────────── */
  function list() {
    var c = client();
    if (!c || !c.database) return Promise.resolve([]);
    return c.database.from('da_star_notes').select('*')
      .then(function (r) {
        if (r && r.error) return [];
        var rows = (r && r.data) || [];
        return rows.map(function (x) {
          var p = x.payload || {};
          p.id = x.id; p.threadId = x.thread_id;
          /* 时间戳统一成数字：jsonb 里读回来可能是字符串 */
          var n = Number(x.at); p.at = isFinite(n) ? n : (Number(p.at) || Date.now());
          return p;
        }).filter(function (p) { return p && p.id && (p.msgs || []).length; });
      })
      .catch(function () { return []; });
  }

  function remove(id) {
    var c = client();
    if (!c || !c.database) return Promise.resolve(false);
    return c.database.from('da_star_notes').delete().eq('id', id).select()
      .then(function () { return true; })
      .catch(function () { return false; });
  }

  /* ── 传讯结束后自动生成一张 ──────────────────────────────
     只在这一轮真的说上话（不是「已读不回」）时才生成，
     并且同一段传讯只生成一张，避免反复刷新页面刷出一堆。 */
  var made = {};
  function fromThread(thread) {
    if (!thread || !thread.id) return Promise.resolve(null);
    if (made[thread.id]) return Promise.resolve(null);
    var note = compose(thread);
    if (!note) return Promise.resolve(null);
    made[thread.id] = 1;
    return save(note).then(function (n) {
      if (n) {
        try {
          window.dispatchEvent(new CustomEvent('da:starnote', { detail: { note: n } }));
        } catch (e) {}
      }
      return n;
    });
  }

  /* ── 分享用的纯文本 ────────────────────────────────────── */
  function toText(note) {
    if (!note) return '';
    var lines = [];
    lines.push('—— ' + (note.name || note.title || '未确认的信号') + ' · ' + (note.relation || '实时传讯'));
    lines.push('');
    (note.msgs || []).forEach(function (m) {
      lines.push((m.r === 'me' ? '你：' : (note.name || 'TA') + '：') + m.t);
      if (m.r === 'ta' && m.c) lines.push('　　（' + cardName(m.c) + '）');
    });
    lines.push('');
    lines.push('　　—— 来自维度锚点 · dimanchor.xyz');
    return lines.join('\n');
  }
  function cardName(card) {
    try {
      var T = window.DA_TAROT;
      if (!T || !T.byId || !card) return '一张牌';
      var c = T.byId(card.id);
      if (!c) return '一张牌';
      return (c.cn || '牌') + (card.rev ? '（逆位）' : '（正位）');
    } catch (e) { return '一张牌'; }
  }

  function copy(note) {
    var text = toText(note);
    if (!text) return Promise.resolve(false);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; })
        .catch(function () { return fallbackCopy(text); });
    }
    return Promise.resolve(fallbackCopy(text));
  }
  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }

  /* ══ 把星笺画成一张长图 ══════════════════════════════════
     底图用现成的传讯页背景（assets/media/relay-statue.webp），
     对话按「聊天界面」的样子排：TA 的气泡在左、你的在右，各带一个头像圆牌。
     画完给一张 dataURL：手机上长按就能保存分享。 */

  var PAPER = 'assets/media/relay-statue.webp';
  var loaded = null;

  function loadImage(src) {
    if (loaded && loaded.src === src) return loaded.promise;
    var img = new Image();
    img.crossOrigin = 'anonymous';
    var p = new Promise(function (res, rej) {
      img.onload = function () { res(img); };
      img.onerror = function () { rej(new Error('底图加载失败')); };
    });
    img.src = src;
    loaded = { src: src, promise: p };
    return p;
  }

  /* 中文按字断行（canvas 没有自动换行） */
  function wrap(ctx, text, maxW) {
    var out = [];
    var line = '';
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (ch === '\n') { out.push(line); line = ''; continue; }
      var test = line + ch;
      if (ctx.measureText(test).width > maxW && line) {
        /* 下一行只剩一两个字就难看，把上一个字挪下来一起 */
        var rest = text.slice(i + 1);
        if (rest.length <= 2 && out.length) {
          out[out.length - 1] = out[out.length - 1] + ch;
          line = '';
          continue;
        }
        out.push(line); line = ch;
      }
      else line = test;
    }
    if (line) out.push(line);
    return out;
  }

  var W = 750;            /* 画布宽 */
  var PAD_X = 44;         /* 左右留白 */
  var PAD_TOP = 210;      /* 顶部留白（放标题） */
  var PAD_BOTTOM = 150;
  var AVA = 44;           /* 头像圆牌直径 */
  var GAP = 16;           /* 气泡之间的间隔 */
  var FS = 21;            /* 正文字号 */
  var LH = 32;            /* 行高 */
  var MAXBUB = 470;       /* 气泡最大宽 */

  /* 圆角矩形路径 */
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function render(note, opts) {
    opts = opts || {};
    return loadImage(opts.paper || PAPER).then(function (img) {
      var ratio = img.height / img.width;
      var paperW = W;
      var paperH = Math.round(paperW * ratio);

      /* 离屏画布量高度 */
      var m = document.createElement('canvas');
      var mc = m.getContext('2d');
      var FONT = '400 ' + FS + 'px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
      mc.font = FONT;

      var blocks = [], y = 0;
      (note.msgs || []).forEach(function (msg) {
        var isMe = msg.r === 'me';
        var lines = wrap(mc, msg.t, MAXBUB - 28);
        /* 气泡宽度随文字自适应：短的句子就该短，不然会压到头像上 */
        var widest = 0;
        lines.forEach(function (ln) { widest = Math.max(widest, mc.measureText(ln).width); });
        var bubW = Math.max(88, Math.min(MAXBUB, Math.ceil(widest) + 30));
        var card = (!isMe && msg.c) ? cardName(msg.c) : '';
        var cardLines = card ? wrap(mc, card, bubW - 28) : [];
        var bubH = 20 + lines.length * LH + (cardLines.length ? 8 + cardLines.length * 22 : 0);
        blocks.push({
          me: isMe, lines: lines, cardLines: cardLines, bubH: bubH, bubW: bubW
        });
        y += bubH + GAP;
      });

      var needH = PAD_TOP + y + PAD_BOTTOM;
      var H = Math.max(paperH, needH);

      var cv = document.createElement('canvas');
      cv.width = W; cv.height = H;
      var ctx = cv.getContext('2d');

      /* 底图铺满；不够高时向下延伸同一张图 */
      ctx.drawImage(img, 0, 0, W, paperH);
      if (H > paperH) {
        ctx.save();
        ctx.beginPath(); ctx.rect(0, paperH - 1, W, H - paperH + 1); ctx.clip();
        ctx.drawImage(img, 0, 0, W, paperH, 0, paperH - 40, W, H - paperH + 40);
        ctx.restore();
      }

      /* 压一层暗：底图本身很亮（天使、金光），不加这层文字读不清 */
      var veil = ctx.createLinearGradient(0, 0, 0, H);
      veil.addColorStop(0, 'rgba(10,6,22,.52)');
      veil.addColorStop(.45, 'rgba(10,6,22,.40)');
      veil.addColorStop(1, 'rgba(6,4,14,.72)');
      ctx.fillStyle = veil;
      ctx.fillRect(0, 0, W, H);

      /* 顶部：名字 + 关系 + 日期 */
      var name = note.name || note.title || '未确认的信号';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#F3EAFF';
      ctx.font = '600 36px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
      ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 14;
      ctx.fillText(name, W / 2, 122);
      ctx.font = '400 19px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
      ctx.fillStyle = 'rgba(226,214,246,.82)';
      ctx.fillText((note.relation || '实时传讯') + ' · ' + fmtDate(note.at), W / 2, 158);
      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(206,184,240,.34)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(W / 2 - 96, 180); ctx.lineTo(W / 2 + 96, 180); ctx.stroke();

      /* 气泡 */
      var yy = PAD_TOP;
      blocks.forEach(function (b) {
        var bubW = b.bubW;
        var bubH = b.bubH;
        /* 头像在气泡外面：TA 的头像在气泡左边，你的头像在气泡右边。
           两边都留出间距，别让半透明的圆牌盖住气泡边缘。 */
        var GAPAV = 16;
        var bx, ax;
        if (b.me) {
          ax = W - PAD_X - AVA;                 /* 头像最靠右 */
          bx = ax - GAPAV - bubW;               /* 气泡在头像左边 */
        } else {
          ax = PAD_X;                           /* 头像最靠左 */
          bx = PAD_X + AVA + GAPAV;             /* 气泡在头像右边 */
        }

        /* 头像圆牌 */
        var g = ctx.createLinearGradient(ax, yy, ax + AVA, yy + AVA);
        if (b.me) { g.addColorStop(0, '#E4D9F6'); g.addColorStop(1, '#B9A2DE'); }
        else { g.addColorStop(0, '#F6E7C2'); g.addColorStop(1, '#C9A87A'); }
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(ax + AVA / 2, yy + AVA / 2, AVA / 2, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#2A1E46';
        ctx.font = '600 18px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(b.me ? '我' : (note.name || 'TA').slice(0, 1), ax + AVA / 2, yy + AVA / 2 + 1);
        ctx.textBaseline = 'alphabetic';

        /* 气泡体 */
        var bg = ctx.createLinearGradient(bx, yy, bx, yy + bubH);
        if (b.me) {
          bg.addColorStop(0, 'rgba(148,112,62,.62)');
          bg.addColorStop(1, 'rgba(96,68,38,.68)');
          ctx.strokeStyle = 'rgba(232,207,158,.4)';
        } else {
          bg.addColorStop(0, 'rgba(66,48,110,.74)');
          bg.addColorStop(1, 'rgba(30,18,56,.82)');
          ctx.strokeStyle = 'rgba(206,184,240,.24)';
        }
        ctx.fillStyle = bg;
        roundRect(ctx, bx, yy, bubW, bubH, 16);
        ctx.fill();
        ctx.lineWidth = 1; ctx.stroke();

        /* 文字 */
        ctx.textAlign = 'left';
        ctx.font = FONT;
        ctx.fillStyle = b.me ? '#FFF7E8' : '#EDE6FA';
        var ty = yy + 10 + FS;
        b.lines.forEach(function (ln, i) { ctx.fillText(ln, bx + 16, ty + i * LH); });
        if (b.cardLines.length) {
          ty += b.lines.length * LH + 8;
          ctx.font = '400 16px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
          ctx.fillStyle = 'rgba(206,184,240,.72)';
          b.cardLines.forEach(function (ln, i) { ctx.fillText(ln, bx + 16, ty + 14 + i * 22); });
        }

        yy += bubH + GAP;
      });

      /* 落款 */
      ctx.textAlign = 'center';
      ctx.font = '400 16px "PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
      ctx.fillStyle = 'rgba(226,214,246,.66)';
      ctx.fillText('—— 维度锚点 · 一段真实发生过的对话 ——', W / 2, H - 78);

      return cv.toDataURL('image/png');
    });
  }

  function fmtDate(ts) {
    try {
      /* 从云端读回的时间戳可能是字符串，先转数字 */
      var n = Number(ts);
      var d = new Date(isFinite(n) && n > 0 ? n : Date.now());
      if (isNaN(d.getTime())) return '';
      return d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
    } catch (e) { return ''; }
  }

  /* 保存成图片：手机上是长按保存，桌面上是下载 */
  function saveImage(note, dataUrl) {
    return render(note).then(function (url) {
      try {
        var a = document.createElement('a');
        a.href = url;
        a.download = '星笺-' + (note.name || '传讯') + '.png';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } catch (e) {}
      return url;
    });
  }

  window.DA_STARNOTE = {
    compose: compose,
    fromThread: fromThread,
    save: save,
    list: list,
    remove: remove,
    toText: toText,
    copy: copy,
    render: render,
    saveImage: saveImage
  };
})();
