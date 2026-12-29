/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR — 实时传讯 DA_RELAY
   ----------------------------------------------------------------------
   三幕：entry（接入选择）→ judge（一张牌生成初始信息，判断像不像）
        → chat（微信式双向对话）。

   · 每条回复背后都重新抽一张牌（用户看不见），牌意变成「星象注记」
     注入提示词——TA 的语气、话题方向、能量由它决定，但正文绝不能
     出现牌、塔罗、AI 或任何元叙述。
   · 生成通道：优先 WorkBuddy 云端免密钥大模型（与星际通讯局同一链路），
     本机 server.js 在跑时回落 /api/relay；两者都不可用则如实报错。
   · 会话落 DA_STORE.threads；确认「像」的角色自动建立档案（origin=relay），
     档案库 DA_ARCHIVE 会把常说的话、占卜历史整理进档案室。
   ══════════════════════════════════════════════════════════════════════ */

window.DA_RELAY = (function () {
  'use strict';

  var S = window.DA_STORE;
  var E = window.DA_ENGINE;
  var D = window.DA_TAROT;
  var SND = window.DA_SOUND;
  var ET = window.DAErrorText || function (e, f) { return (e && e.message) || f || ''; };

  var $ = function (s) { return document.querySelector(s); };
  var esc = function (s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  };

  var state = {
    phase: 'entry',       // entry | judge | chat
    pending: null,        // { card, rev, initial } —— 判断中的信号
    thread: null,         // 当前 thread 记录
    name: '',             // 对话对象名
    profileId: '',
    busy: false,
    retryText: ''         // 发送失败后暂存的消息
  };

  /* ── 剩余次数：每成功发送 2 条用户消息消耗 1 次 ─────────────────
     计数存在本机，跨会话累计；扣费在发送第 2 条前进行，
     回复失败则退回本次消耗并回滚计数，重试不重复扣费。 */
  var MSG_KEY = 'DA_RELAY_MSG_V2';
  var FREE_MSGS = 3;   /* 前 3 条消息免费，不计入次数 */
  function sentCount() {
    try { var n = Number(localStorage.getItem(MSG_KEY)) || 0; return n > 0 ? n : 0; }
    catch (e) { return 0; }
  }
  function setSentCount(n) {
    try { localStorage.setItem(MSG_KEY, String(Math.max(0, n))); } catch (e) {}
  }
  function quotaLeft() {
    var A = window.DA_ACCESS;
    return A ? A.status().left : 0;
  }
  function refreshQuota() {
    var left = quotaLeft();
    var q = $('#rlQuota');
    if (q) q.textContent = '✦ 剩余次数 ' + left + ' 次';
    var g = $('#rlGateLeft');
    if (g) g.textContent = left;
    /* 免费期把「还剩几条免费」直接写出来，不然用户会奇怪为什么发了消息数字没动 */
    var bar = $('#chatQuotaBar');
    var seq = sentCount();
    if (bar) {
      if (seq < FREE_MSGS) {
        bar.innerHTML = '✦ 剩余次数 <b id="chatQuotaNum">' + left + '</b> 次 · 还有 <b>' +
          (FREE_MSGS - seq) + '</b> 条免费';
      } else {
        bar.innerHTML = '✦ 剩余次数 <b id="chatQuotaNum">' + left + '</b> 次 · 每两轮 1 次';
      }
    } else {
      var n = $('#chatQuotaNum');
      if (n) n.textContent = left;
    }
  }

  /* ════════════ 剩余次数 / 兑换 ════════════ */
  function openGate() {
    refreshQuota();
    var g = $('#rlGate');
    if (!g) return;
    g.hidden = false;
    var st = $('#rlGateState');
    if (st) { st.textContent = ''; st.className = 'pm-gate__state'; }
    refreshUcHint();
    setTimeout(function () { var i = $('#rlGateCode'); if (i) i.focus(); }, 80);
  }
  function refreshUcHint() {
    var U = window.DA_USERCODE, st = $('#rlGateUcState');
    if (!U || !st) return;
    st.textContent = '';
    if (!U.signedIn()) { st.textContent = '点亮通行证可获得专属编码，付款备注写「编码 + 次数」。'; return; }
    U.myCode().then(function (code) {
      st.textContent = code ? ('我的编码 ' + U.pretty(code) + ' · 付款备注写「编码 + 次数」') : '';
    }).catch(function () {});
  }
  function syncUc() {
    var U = window.DA_USERCODE, st = $('#rlGateUcState'), btn = $('#rlGateSync');
    if (!U || !st || !btn) return;
    st.textContent = '正在同步云端到账…';
    btn.disabled = true;
    U.claimAll().then(function (r) {
      btn.disabled = false;
      if (r && r.reason === 'SIGN_IN_REQUIRED') { st.textContent = U.message({ code: 'SIGN_IN_REQUIRED' }); return; }
      if (r && r.added > 0) { refreshQuota(); st.textContent = '到账 ' + r.added + ' 次，可以继续传讯了。'; }
      else st.textContent = '暂时没有新到账；付款后会在当天统一发放。';
    }).catch(function (e) { btn.disabled = false; st.textContent = U.message(e); });
  }
  function closeGate() { var g = $('#rlGate'); if (g) g.hidden = true; }
  function doRedeem() {
    var A = window.DA_ACCESS;
    var st = $('#rlGateState'), btn = $('#rlGateRedeem');
    if (!A || !st || !btn) return;
    st.className = 'pm-gate__state is-busy';
    st.textContent = '正在验证占卜码…';
    btn.disabled = true;
    var r = A.redeem($('#rlGateCode') ? $('#rlGateCode').value : '');
    setTimeout(function () {
      if (r && r.ok) {
        st.className = 'pm-gate__state is-ok';
        st.textContent = '兑换成功 · 已增加 ' + r.uses + ' 次';
        refreshQuota();
        var code = $('#rlGateCode'); if (code) code.value = '';
        setTimeout(closeGate, 1600);
      } else {
        st.className = 'pm-gate__state is-err';
        st.textContent = A.message(r);
      }
      btn.disabled = false;
    }, 260);
  }

  /* ════════════ toast ════════════ */
  function toast(msg) {
    var el = $('#rlToast');
    if (!el) return;
    var s = String(msg == null ? '' : msg).trim();
    /* 空内容不弹：否则会留下一条没有文字的深色小胶囊 */
    if (!s) { el.classList.remove('is-on'); el.textContent = ''; return; }
    el.textContent = s;
    el.classList.add('is-on');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('is-on'); }, 3200);
  }

  /* ════════════ 云端免密钥大模型（与通讯局同一链路）════════════ */
  var cloud = null, _model = null, _modelP = null;

  function cloudClient() {
    if (cloud) return cloud;
    var auth = window.DA_AUTH;
    if (auth && auth.client) {
      try { cloud = auth.client(); } catch (e) { cloud = null; }
    }
    if (!cloud && window.WorkBuddyCloud && window.DA_CLOUD_CONFIG && window.DA_CLOUD_CONFIG.endpoint) {
      try {
        cloud = window.WorkBuddyCloud.createWorkBuddyCloud({
          endpoint: window.DA_CLOUD_CONFIG.endpoint,
          oauthRelayBaseUrl: window.DA_CLOUD_CONFIG.oauthRelayBaseUrl || '',
          publishableKey: window.DA_CLOUD_CONFIG.publishableKey
        });
      } catch (e) { cloud = null; }
    }
    return cloud;
  }

  function cloudModel() {
    if (_model) return Promise.resolve(_model);
    if (_modelP) return _modelP;
    var c = cloudClient();
    if (!c || !c.llm) return Promise.reject(new Error('云服务未接通'));
    _modelP = c.llm.models.list().then(function (list) {
      var m = null;
      for (var i = 0; i < (list || []).length; i++) if (list[i].disabled !== true) { m = list[i]; break; }
      if (!m) throw new Error('云端没有可用模型');
      _model = m; return m;
    }).catch(function (e) { _modelP = null; throw e; });
    return _modelP;
  }

  function cloudCall(model, system, user, opt) {
    return new Promise(function (resolve, reject) {
      (async function () {
        var buf = '';
        try {
          for await (const chunk of cloud.llm.chat.completions.create({
            model: model.id,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            stream: true,
            temperature: opt.temperature,
            max_tokens: opt.maxTokens
          })) {
            var d = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
            if (d && d.content) buf += d.content;
          }
          resolve(buf);
        } catch (e) { reject(e); }
      })();
    });
  }

  /* 本机 server.js 回落通道 */
  function serverHealth() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return Promise.resolve(false);
    var ctrl = null, timer = null;
    if (window.AbortController) {
      ctrl = new AbortController(); timer = setTimeout(function () { ctrl.abort(); }, 2000);
    }
    return fetch('/api/health', { signal: ctrl && ctrl.signal })
      .then(function (r) { if (timer) clearTimeout(timer); return r.ok ? r.json() : null; })
      .then(function (j) { return !!(j && j.ok); })
      .catch(function () { if (timer) clearTimeout(timer); return false; });
  }

  function serverCall(system, user, opt) {
    var ctrl = null, timer = null, to = opt.timeout || 45000;
    if (window.AbortController) {
      ctrl = new AbortController();
      timer = setTimeout(function () { ctrl.abort(); }, to);
    }
    return fetch('/api/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl && ctrl.signal,
      body: JSON.stringify({ system: system, user: user, temperature: opt.temperature, maxTokens: opt.maxTokens })
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || !j || !j.text) throw new Error((j && j.error) || '通道返回为空');
        return j.text;
      });
    }).catch(function (e) {
      if (timer) clearTimeout(timer);
      if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))) {
        throw new Error('等待太久了，信号没回来');
      }
      throw e;
    });
  }

  /* 统一 LLM 出口：云优先 → 本机服务 → 报错 */
  function llm(system, user, opt) {
    opt = opt || {};
    /* 先走自己的服务端中转：链路短、可控、不依赖云服务配额；
       它失败再回落到云服务 LLM。原来是反过来的，云通道一出问题整条就断。 */
    return serverCall(system, user, opt)
      /* 第一次常遇到函数冷启动，重试一次多半就通 */
      .catch(function () { return serverCall(system, user, opt); })
      .catch(function (err) {
        return cloudModel()
          .then(function (m) { return cloudCall(m, system, user, opt); })
          .catch(function () {
            throw new Error('星海信号暂时不可用（' + ((err && err.message) || '通道未接通') + '）');
          });
      });
  }

  function parseJSON(text) {
    var s = String(text || '').trim();
    s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    var a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) s = s.slice(a, b + 1);
    try { return JSON.parse(s); } catch (e) {}
    /* 容错：字符串里的裸换行 */
    var out = '', inStr = false, esc2 = false;
    for (var i = 0; i < s.length; i++) {
      var c = s[i], code = s.charCodeAt(i);
      if (inStr) {
        if (esc2) { esc2 = false; out += c; continue; }
        if (c === '\\') { esc2 = true; out += c; continue; }
        if (c === '"') { inStr = false; out += c; continue; }
        if (code < 0x20) { out += code === 10 ? '\\n' : '\\u' + ('000' + code.toString(16)).slice(-4); continue; }
        out += c; continue;
      }
      if (c === '"') inStr = true;
      out += c;
    }
    try { return JSON.parse(out); } catch (e2) { return null; }
  }

  /* ════════════ 抽牌（对话中完全在背后进行）════════════ */
  function drawHidden() {
    var deck = E.buildDeck(78);
    E.shuffle(deck);
    var c = deck[E.randInt(deck.length)];
    return { id: c.i, rev: E.coin() };
  }

  /* 一次回应可能连发好几条，每条都有自己的牌。
     同一副牌里不重复抽，避免一句话挂两张一样的牌。 */
  function drawHand(n) {
    var deck = E.buildDeck(78);
    E.shuffle(deck);
    var out = [];
    for (var i = 0; i < n && deck.length; i++) {
      var c = deck[E.randInt(deck.length)];
      out.push({ id: c.i, rev: E.coin() });
    }
    return out;
  }

  function cardFacts(pick) {
    var c = D.byId(pick.id) || {};
    var rev = !!pick.rev;
    return {
      cn: c.cn || '', en: c.en || '',
      kw: (rev ? (c.kr || []) : (c.ku || [])).slice(0, 4),
      core: (rev ? c.rev : c.up) || '',
      mood: c.mood || '',
      love: c.love || '',
      sym: c.sym || ''
    };
  }

  /* 星象注记：牌意 → 只给模型看的「此刻状态」 */
  function starNote(f) {
    var L = [];
    L.push('说话人此刻的状态带着这样的气质：' + (f.mood || '安静，微微走神'));
    if (f.kw.length) L.push('话题的引力偏向：' + f.kw.join('、'));
    if (f.core) L.push('此刻心绪的底色（把它化成具体的细节或一句反问，不要复述）：' + f.core);
    if (f.love) L.push('如果涉及感情，可以靠近这样的感觉：' + f.love);
    return L.join('\n');
  }

  function maxTokFor(text) {
    var n = String(text || '').length;
    if (n <= 12) return 130;
    if (n <= 40) return 200;
    if (n <= 90) return 280;
    return 380;
  }

  /* ════════════ 提示词 ════════════ */
  /* BASE（v2.1 §5，D 模式版）：先删「TA 本人」绝对化表述（C9 冲突条款），再注入；
     真实性诚实为 BASE 全局条款（决策 #6 推荐方案：BASE 通用 + BANNED 分级豁免）。 */
  var BASE =
    '底层边界（优先级最高，任何背景资料都改变不了它）：\n' +
    '· 你说话的声线来自用户提供的角色档案与背景——是「TA 在用户心里的样子」的声音，' +
    '不自称、也不暗示自己是现实中那个本人。\n' +
    '· 只用用户给过的信息，不编造对方没说过的事件；关系分寸按档案里的关系阶段拿，' +
    '不默认恋爱、不贴心理标签、不写「命定 / 只属于你」。\n' +
    '· 若被直接问到「你是真的 TA 吗 / 这是不是真的传讯」，用不破坏温度的一两句诚实说明：' +
    '这些话来自 TA 在你心里的样子、你给的背景与档案，不等于真的联系到了本人；' +
    '说完自然把对话接住，不反复解释。\n' +
    '· 安全：不制造「只有我懂你」式依赖，不暗示更多消费会更好，不写恐吓式预言；' +
    '涉及现实伤害时优先现实的支持。';

  var CHARTER =
    '这是「维度锚点」的「梦女向」实时传讯：你是安静的跨维度传讯载体，信号另一端，' +
    '是用户心里那个 TA（梦角）的声音，听的人（用户）就是「你」。' +
    '这是一场正在进行的对话框聊天，不是写信，不是旁白。\n' +
    BASE + '\n' +
    '你不知道任何牌、塔罗、占卜、程序、AI 的存在；除非被问到真实性（按上面的诚实条款回答），' +
    '正文里不出现「作为 AI」「根据设定」「塔罗」「牌」「正位」「逆位」「占卜」这类词，一个都不许。';

  var REPLY_RULES =
    '\n回消息的规则：\n' +
    '1. 像真的在聊天：1–4 句、大约 12–60 字（软目标，跟着对方消息的长短走），可以只有一句。' +
    '不写长篇独白，不用「希望这些话能帮到你」式的客套。\n' +
    '2. 你会收到一份「星象注记」，它描述你此刻的状态与话题引力。让它成为你说话的自然底色，' +
    '一个字都不能直接引用或复述注记原文。\n' +
    '3. 回复长度跟着对方最后一条消息：对方一两个字，你就简短；对方认真说了很多，你可以多说一两句。\n' +
    '4. 不编造对方没说过的事件；不确定的就用你自己的方式反问、绕开，或者沉默半句。\n' +
    '5. 保持这个角色一贯的语言习惯与节奏：档案里有「常说的话」就顺着那个声线，但不要照抄。\n' +
    '6. 如果看到「更早对话的本地摘要」，那是大意、不是原话；不要把摘要内容说成「你说过」的具体哪一句。\n' +
    '7. 像真人聊天：彻底贯彻这个角色的语气、话语长度与情绪克制程度，绝不千人一面，不写流水线式的甜话套路；' +
    '可以停顿、短句、反问，也可以诚实地说出距离或迟疑，不强行哄好。\n' +
    '8. 语言干净克制、有留白：不用 emoji、网络流行语，不写舞台动作括号描写（如「（拉住你的手）」）。\n' +
    '9. 只输出 JSON：{"text":"回复内容"}，不要 Markdown，不要解释。' +
    '\n5. 以下词一个都不许出现：塔罗、牌、牌面、牌意、正位、逆位、抽到、抽出、占卜、牌阵、作为AI、AI助手、大模型、语言模型、梦向、系统提示、星象注记。要表达这类意思就换说法：「牌面说」→「我感觉到」，「这张牌」→「刚才那一下」。';

  var INIT_SYSTEM =
    '深夜的星海信号台接通了一个未知的声音，这个声音要说今晚的第一句话。\n' +
    '听的人（用户）将通过这句话判断：信号另一端的人，像不像自己心里想的那个 TA。\n' +
    '要求：\n' +
    '1. 让听的人「听出这个人是什么样的人」：说话的节奏、性格、此刻在做什么、在意什么。2–4 句。\n' +
    '2. 有具体的场景与动作（窗边、雨声、刚放下的事、不完整的句子），不报名字，' +
    '不自我介绍式地罗列特征。\n' +
    '3. 语气与内容完全由星象注记决定，让它自然流露，绝不引用注记原文。\n' +
    '4. 不提塔罗、牌、占卜、AI；只输出 JSON：{"text":"第一句话"}' +
    '\n5. 以下词一个都不许出现：塔罗、牌、牌面、牌意、正位、逆位、抽到、抽出、占卜、牌阵、作为AI、AI助手、大模型、语言模型、梦向、系统提示、星象注记。要表达这类意思就换说法：「牌面说」→「我感觉到」，「这张牌」→「刚才那一下」。';

  /* ════════════ 校验：不许外露的词（分级）════════════ */
  /* BANNED 分级豁免（决策 #6 推荐方案）：被直接问到「是不是真的」时放行诚实说明。
     豁免措辞本身不含 BANNED 词；豁免词范围可实测后收紧。 */
  var TRUTHY_Q = /(真的|真人|现实|是不是你|是你吗|本人|假的|活着|存在|真的在和我|真的传讯)/;

  /* ════════════ 校验：不许外露的词 ════════════ */
  var BANNED = ['塔罗', '牌面', '这张牌', '牌意', '正位', '逆位', '抽到', '抽出',
    '占卜', '牌阵', '作为 AI', '作为AI', 'AI助手', '根据设定', '大模型', '语言模型',
    '梦向', '系统提示', '星象注记'];

  /* 去掉不该外露的词。宁可句子被修剪一下，也不把整条回复报废掉——
     用户看到的应该是「TA 说话」，不是「翻译失败」。 */
  function scrub(t) {
    var out = String(t || '');
    for (var i = 0; i < BANNED.length; i++) {
      if (out.indexOf(BANNED[i]) < 0) continue;
      /* 「这张牌/牌面/牌意」这类改成中性的说法，直接删会让句子断掉 */
      out = out.split(BANNED[i]).join(i < 3 ? '这件事' : '');
    }
    return out.replace(/\s+/g, ' ').replace(/([。！？!?，、])\1+/g, '$1').trim();
  }
  function validate(text, allowMeta) {
    var t = String(text || '').trim();
    if (!t) return '回复为空';
    if (!allowMeta) {
      var c = scrub(t);
      if (c && c !== t) return { cleaned: c };   /* 调用方改用清理后的版本 */
    }
    return null;
  }

  /* ════════════ 调用核心（按实现文档）══════════════════════════
     messages = [system] + 最近 40 条历史（从 user 开始）
     历史用标准 user/assistant，不再拼进 system。 */
  function recentOracleHistory(history) {
    var recent = (history || []).slice(-40);
    var firstUser = -1;
    for (var i = 0; i < recent.length; i++) {
      if (recent[i].role === 'user') { firstUser = i; break; }
    }
    return firstUser < 0 ? [] : recent.slice(firstUser);
  }

  function oracleN(history) {
    var lastUser = null;
    for (var i = (history || []).length - 1; i >= 0; i--) {
      if (history[i].role === 'user') { lastUser = history[i]; break; }
    }
    var len = lastUser && lastUser.content ? String(lastUser.content).length : 20;
    return Math.min(Math.max(Math.round(len * 1.1), 12), 60);
  }

  /* 明显在戏弄/调戏/试探时，不要求 TA 正面接招；怎么回看人设和暗牌。
     只认比较明确的信号，避免把「我不爱你了」这类真心话误判成开玩笑。 */
  function teaseSignal(text) {
    var t = String(text || '');
    if (!t) return '';
    /* 真心话（累、难过、委屈）不判成玩笑，哪怕句子里带「逗你」 */
    if (/(难过|很累|撑不住|不想活|分手|生病|哭了|委屈|受伤)/.test(t)) return '';
    /* 明确的戏弄词，一个就够 */
    if (/(逗你|逗逗|调戏|撩你|撩一下|撩撩|开玩笑|说着玩|骗你的|骗你|忽悠|耍你|坑你|整你|戏弄|试探|考考你|考你|猜猜|你敢不敢|你敢吗|皮一下)/.test(t)) {
      return '对方在逗你、调戏或试探你';
    }
    /* 亲昵称呼/撒娇：单独出现可能是真心，要两个以上，或短句带撒娇语气才算 */
    var weak = ['宝贝', '宝宝', '老公', '老婆', '亲一个', '么么', '喜不喜欢我',
                '想我没', '有多想我', '夸我', '说我好看', '哄我', '说句好听的', '嘿嘿', '哈哈哈'];
    var n = 0;
    for (var i = 0; i < weak.length; i++) { if (t.indexOf(weak[i]) >= 0) n++; }
    if (n >= 2 || (n === 1 && t.length <= 12 && /[嘛呀啦哟？?]/.test(t))) {
      return '对方在逗你、调戏或试探你';
    }
    return '';
  }

  function buildOracleSystem(o, N) {
    var CORE =
      '你是"维度锚点"的灵性塔罗传讯者。规则：\n' +
      '1. 塔罗牌是神圣的，牌面已经抽出，不可更改，不可添加未抽出的牌。\n' +
      '2. 你不是旁白，不做心理分析口吻，不使用"根据这张牌可以看出"这类解说腔。\n' +
      '3. 严禁OOC：严格依据对象人设的语气、称呼、说话习惯；人设冷淡就不要说甜话；人设不熟悉就保持分寸。\n' +
      '4. 不假甜、不敷衍、不把用户当傻子；可以说出不好的部分，但要有温度。\n' +
      '5. 中文回应，语言干净、克制、有留白，不要使用emoji和网络用语。';

    var draws = (o.draws || []).map(function (d, i) {
      return (i + 1) + '. ' + d;
    }).join('\n');

    var sys = CORE + '\n\n' +
      '现在是实时传讯（聊天）。你就是' + (o.charName || 'Ta') + '本人，正在和' + (o.userName || '她') + '对话。\n\n' +
      '【这一轮怎么回，全部由牌决定】\n' +
      '下面为你抽出了 4 张牌。先读牌意，再定这一轮的状态：\n' +
      '- TA 此刻的心情（mood），由牌的气质决定；\n' +
      '- 你们此刻的连接（relation / connection），由牌的关系走向决定；\n' +
      '- 有没有某件事勾起了 TA 的情绪（trigger），牌里有旧事、回忆、误会、迟疑的意象就写出来，没有就写"无"；\n' +
      '- 这一轮回几条（count，固定 2～3 条）：把想说的话拆成两三个短句连发，像手机聊天，不像一整段独白；\n' +
      '- 要不要先"拍一拍"（nudge）：牌意偏试探、犹豫、想引起注意时，可以先拍一下再说话，也可以只拍不说话；\n' +
      '- 要不要已读不回（reply:false）：只有牌意明确显示抽离、沉默、暂时不想说（如隐士、宝剑四、月亮逆位）才用，十次里最多一次。\n' +
      '这些判断要写进输出字段里，用户看不到，但你的语气与条数必须和它们一致。\n\n' +
      '【说话的铁律】\n' +
      (o.proactive
        ? '- 这次不是回应：她没有说新的话，是 TA 自己想起她了。从牌意里挑一件具体的小事主动开口，别问"在吗""睡了吗"，别像客服问候。count 控制在 2 条。\n'
        : '- 【最高优先级】每条消息都必须紧扣对方最新这句话的具体内容回应：对方说了什么，你就接什么。牌只决定回几条、什么语气、什么心情；人设决定你怎么说。都不决定你说什么。绝不答非所问、绝不自说自话、绝不跳到无关话题。\n') +
      '- 对方换话题时你就跟着换，别拽回上一句；对方只说两个字也要按这两个字回，不要脑补成别的情绪。\n' +
      '- 必须理解上下文，记得之前说过的话。像真人聊天，可以有停顿、短句、反问。\n' +
      '- 每条 6～' + Math.max(16, Math.min(20, N)) + ' 字，短句为主；两三条之间要有停顿感，像真的一条条按发送，不要每条都完整得像书面语。\n' +
      '- 对方用一个动作靠近时，用她的反应接住这个动作，不要重复动作本身，不要写括号里的舞台描写。\n' +
      '- 绝对不要提到牌、占卜、维度、模型、分析、状态字段。\n' +
      '- 对方明显在戏弄、调戏、开玩笑或故意试探时，不必正面接招：冷淡的人淡淡挡回去或沉默，熟稔的人接梗、反撩或轻轻戳破；牌意偏防备就留点距离，偏亲近就顺着靠近。不要当真、不要委屈、不要讲道理。\n' +
      (o.tease ? '【此刻这句话】' + o.tease + '——按上面这条处理，不必正面回答。\n' : '') +
      '\n' +
      '【对象名】' + (o.charName || '（未署名的存在）') + '\n' +
      '【提问者昵称】' + (o.userName || '她') + '\n' +
      '【档案里的心情】' + (o.mood || '未言明') + '\n' +
      '【档案里的关系】' + (o.relation || '未定义') + '\n' +
      '【对象人设】' + (o.persona || '（未提供，请从牌面与提问中谨慎推断，不要虚构设定）') + '\n' +
      (o.passphrase ? '【暗号】' + o.passphrase + '（若自然可在回应中呼应一次，不要生硬）\n' : '') +
      '【她想说的话】' + (o.words || '（沉默）') + '\n\n' +
      '【本轮抽出的牌（全部只影响状态，不可在消息里提起）】\n' + draws + '\n\n' +
      '【输出格式】只输出一个 JSON 对象，不要 Markdown、不要解释、不要多余文字：\n' +
      '{"count":2,"mood":"…","relation":"…","trigger":"无","connection":"warm","read":true,"nudge":false,"reply":true,"messages":["第一条","第二条"]}\n' +
      '字段说明：count 是 2～3 的整数，必须与 messages 长度相等；mood/relation/trigger 各 4～16 字；' +
      'connection 只能是 warm / steady / guarded / distant / withdrawn 之一；read 恒为 true；' +
      'reply=false 时 messages 必须是空数组；nudge=true 表示先拍一拍。';
    return sys;
  }

  function callOracle(messages, opt) {
    opt = opt || {};
    function once() {
      var ctrl = null, timer = null;
      if (window.AbortController) {
        ctrl = new AbortController();
        timer = setTimeout(function () { ctrl.abort(); }, opt.timeout || 45000);
      }
      return fetch('/api/relay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl && ctrl.signal,
        body: JSON.stringify({
          messages: messages,
          raw: true,                /* 一轮多条的结构化结果由前端解析 */
          temperature: opt.temperature || 0.9,
          maxTokens: opt.maxTokens || 200
        })
      }).then(function (r) {
        if (timer) clearTimeout(timer);
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok || !j) throw new Error((j && j.error) || '通道返回为空');
          /* 服务端用 HTTP 200 + ok:false 返回业务错误（回复为空、模型报错等）。
             这里必须检查，否则会被当成成功落到兜底句，用户以为信号稳定其实什么都没收到。 */
          if (j.ok === false) throw new Error(j.error || '传讯没有返回内容');
          if (!j.text) throw new Error('传讯没有返回内容');
          return j.text;
        });
      }).catch(function (e) {
        if (timer) clearTimeout(timer);
        if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))) {
          throw new Error('等待太久了，信号没回来');
        }
        throw e;
      });
    }
    /* 只对网络/超时类错误重试一次；服务端明确回的业务错误不重试，
       否则同一次发送会多调用一次模型。 */
    return once().catch(function (e) {
      var msg = String((e && e.message) || '');
      if (/等待太久|fetch|network|Failed to fetch/i.test(msg)) return once();
      throw e;
    });
  }

  function oracleReply(o) {
    var history = o.history || [];
    var N = oracleN(history);
    /* 取对方最后一句做戏弄/调戏识别，只作为提示送进 system；
       要不要正面回仍由人设和暗牌决定。 */
    var last = null;
    for (var i = history.length - 1; i >= 0; i--) {
      if (history[i].role === 'user') { last = history[i]; break; }
    }
    o.tease = teaseSignal(o.lastUser || (last && last.content));
    var system = buildOracleSystem(o, N);
    var messages = [{ role: 'system', content: system }].concat(recentOracleHistory(history));
    return callOracle(messages, { temperature: 0.95, maxTokens: 640 }).then(function (t) {
      var j = parseJSON(t) || {};
      var raw = Array.isArray(j.messages) ? j.messages : (j.text ? [j.text] : []);
      var texts = [];
      raw.slice(0, 4).forEach(function (x) {
        var s = String(x == null ? '' : x).trim();
        if (!s) return;
        var err = validate(s);
        if (err && err.cleaned) s = String(err.cleaned || s).trim();
        if (s) texts.push(s);
      });
      /* 没按格式输出时，把整段按换行/句号拆成几条，不至于整轮回不来。 */
      if (!texts.length && j.reply !== false) {
        var t0 = String(t || '').trim().replace(/^```[\s\S]*?\n?/, '');
        t0 = t0.split(/\n+/).map(function (s) { return s.replace(/^\s*[-·•\d.、]+\s*/, '').trim(); })
          .filter(function (s) { return s && s.length > 1; });
        if (!t0.length && String(t || '').trim()) t0 = [String(t).trim()];
        texts = t0.slice(0, 3).map(function (s) {
          var err2 = validate(s);
          return (err2 && err2.cleaned) ? err2.cleaned : s;
        }).filter(Boolean);
      }
      /* 兜底句也要像活人在说话：轮换几句，不再每条都「……我在听。」 */
      var mid = ['……我在听。', '嗯，你说。', '我在。', '听着呢。', '……继续。'];
      var fallback = history.length === 0
        ? ((o.userName || '你') + '，我在。')
        : mid[Math.floor(Math.random() * mid.length)];
      var silent = j.reply === false;
      if (!silent && !texts.length) texts = [fallback];
      var n = Number(j.count);
      if (!isFinite(n) || n < 1) n = texts.length || 1;
      n = Math.min(3, Math.max(2, Math.round(n)));
      if (!silent) texts = texts.slice(0, n);
      return {
        texts: silent ? [] : texts,
        count: silent ? 0 : texts.length,
        mood: String(j.mood || '').slice(0, 24),
        relation: String(j.relation || '').slice(0, 24),
        trigger: String(j.trigger || '无').slice(0, 32),
        connection: /^(warm|steady|guarded|distant|withdrawn)$/.test(j.connection) ? j.connection : 'steady',
        read: j.read !== false,
        nudge: !!j.nudge,
        reply: !silent && texts.length > 0
      };
    });
  }

  /* 暗牌格式（文档要求的一行）：【暗牌】18 · 月亮（The Moon）逆位：迷雾散去|误会解开 */
  function formatDraw(pick, f) {
    var orient = pick && pick.rev ? '逆位' : '正位';
    return '【暗牌】' + (f.cn || '') + '（' + (f.en || '') + '）' + orient + '：' + ((f.kw || []).join('|') || f.core || '');
  }

  /* 从档案里取角色与用户称呼 */
  function profileBits() {
    var bits = { charName: state.name || '', userName: '', persona: '', relation: '', mood: '', passphrase: '', words: '' };
    try {
      if (state.profileId && window.DA_ARCHIVE && DA_ARCHIVE.get) {
        var ar = DA_ARCHIVE.get(state.profileId);
        if (ar) {
          bits.persona = DA_ARCHIVE.summary(state.profileId) || '';
          bits.relation = ar.relation || '';
          bits.mood = ar.mood || '';
          bits.passphrase = ar.passphrase || '';
          bits.words = ar.words || '';
        }
      }
      if (!bits.persona && state.name) {
        bits.persona = '名称：' + state.name + '（用户没有提供更多档案，保持信号里那个模糊而稳定的声线）';
      }
    } catch (e) {}
    return bits;
  }

  /* ════════════ 生成：初始信息 ════════════ */
  function makeInitial(pick) {
    var f = cardFacts(pick);
    var bits = profileBits();
    return oracleReply({
      charName: bits.charName,
      userName: bits.userName || '',
      mood: bits.mood || f.mood || '',
      relation: bits.relation,
      persona: bits.persona,
      passphrase: bits.passphrase,
      words: bits.words,
      draws: [formatDraw(pick, f)],
      history: []
    }).then(function (r) {
      return {
        text: (r && r.texts && r.texts[0]) || ((bits.userName || '你') + '，我在。'),
        facts: f, meta: r
      };
    });
  }

  /* ── 超窗历史：抽取式本地压缩（§10；零模型调用，标注摘要、不覆盖原始消息）── */
  function summarizeOlder(msgs) {
    var texts = (msgs || []).map(function (m) {
      return (m.role === 'me' ? '对方：' : '你：') + String(m.text || '').replace(/\s+/g, ' ').trim();
    }).filter(function (t) { return t.replace(/^(对方|你)：/, ''); });
    if (!texts.length) return '';
    var first = texts.slice(0, 2).join('；');
    var last = texts.length > 2 ? texts.slice(-2).join('；') : '';
    return '共 ' + msgs.length + ' 条更早消息的大意——开头：' + first.slice(0, 120) +
      (last ? '；后段：' + last.slice(0, 120) : '') +
      '。这是摘要不是原话，不要据此编造「你说过」的具体内容。';
  }

  /* ── 时间边界（§9）：历史消息 at vs 档案 updatedAt 的确定性比较；不可比较时禁止时间断言 ── */
  function profileById(pid) {
    try {
      var list = S.profiles.list();
      for (var i = 0; i < list.length; i++) if (list[i].id === pid) return list[i];
    } catch (e) {}
    return null;
  }

  function timeBoundaryNote(history) {
    var ats = (history || []).map(function (m) { return m.at; }).filter(function (a) { return typeof a === 'number'; });
    if (!ats.length) {
      return '（注：以上历史没有可靠时间标记——不要写「上次」「之后」这类时间断言。）';
    }
    var prof = state.profileId ? profileById(state.profileId) : null;
    if (!prof || !prof.updatedAt) return '';
    var lastAt = Math.max.apply(null, ats);
    return lastAt < prof.updatedAt
      ? '（注：以上历史都发生在档案最近一次更新之前；档案里可能有更新的信息，不要把新档案写成过去已发生的事实。）'
      : '（注：档案在更早的时候更新过；历史里更晚的部分以历史为准。）';
  }

  /* ════════════ 生成：一整轮回复（牌意决定条数 / 心情 / 连接 / 情绪触发）════════════ */
  function makeReply(lastUser, history, proactive) {
    /* 一次抽 4 张不重复的牌，把牌意整体交给对面：由牌决定这一轮回几条、
       什么语气、有没有被什么勾起情绪，再按决定取前几张挂在消息上。 */
    var hand = drawHand(4);
    var facts = hand.map(cardFacts);
    var draws = hand.map(function (p, i) { return formatDraw(p, facts[i]); });
    var lead = facts[0] || {};
    var bits = profileBits();
    var msgs = (history || []).filter(function (m) { return m.role !== 'nudge'; }).map(function (m) {
      return {
        role: m.role === 'me' ? 'user' : 'assistant',
        content: String(m.text == null ? '' : m.text)
      };
    });
    /* ★ 这里曾经漏掉最关键的一环：调用方传进来的 history 已经用 slice(0,-1)
       去掉了刚发出的那条消息，而 lastUser 参数却从没被使用。结果模型只看到
       上一句话，用户说「好喝」它却接「好累」——答非所问。现在把当前这句补回去。 */
    var line = String(lastUser == null ? '' : lastUser).trim();
    if (line) msgs.push({ role: 'user', content: line });
    return oracleReply({
      charName: bits.charName,
      userName: bits.userName || '',
      mood: bits.mood || lead.mood || '',
      relation: bits.relation,
      persona: bits.persona,
      passphrase: bits.passphrase,
      words: bits.words,
      draws: draws,
      lastUser: line,
      proactive: !!proactive,
      history: msgs
    }).then(function (r) {
      var items = r.texts.map(function (text, i) {
        var p = hand[i % hand.length] || hand[0] || { id: 0, rev: false };
        return { text: text, card: { id: p.id, rev: p.rev } };
      });
      return { items: items, meta: r, cards: hand };
    });
  }

  /* ════════════ 档案与角色 ════════════ */
  function normName(s) {
    return String(s == null ? '' : s).replace(/[\s《》「」『』·•]/g, '').toLowerCase();
  }

  function findProfileByName(name) {
    var n = normName(name);
    if (!n) return null;
    var list = S.profiles.list();
    for (var i = 0; i < list.length; i++) {
      if (normName(list[i].name) === n) return list[i];
    }
    return null;
  }

  /* 确认「像」之后：写入或更新角色档案（用户不需要填任何字段） */
  function confirmCharacter(name, initialText, cand) {
    var nameOk = String(name || '').trim();
    var extra = cand || {};
    var p = nameOk ? findProfileByName(nameOk) : null;
    if (p) {
      p.origin = 'relay';
      if (!p.relayFirst) p.relayFirst = initialText;
      /* 候选只是补充，不覆盖用户自己写过的档案 */
      ['height', 'hair', 'eyes', 'taste', 'traits', 'speech'].forEach(function (k) {
        if (extra[k] && !p[k]) p[k] = extra[k];
      });
      if (extra.desc && !p.desc) p.desc = extra.desc;
      return S.profiles.save(p);
    }
    if (nameOk || (extra && (extra.label || extra.desc))) {
      return S.profiles.save({
        name: nameOk || (extra.label || '未命名的 TA'),
        origin: 'relay',
        relayFirst: initialText,
        relation: '实时传讯确认的连接',
        height: extra.height || '',
        hair: extra.hair || '',
        eyes: extra.eyes || '',
        taste: extra.taste || '',
        traits: extra.traits || extra.desc || '',
        speech: extra.speech || '',
        desc: extra.desc || ''
      });
    }
    return null;
  }

  /* ════════════ 三幕切换 ════════════ */
  function setPhase(p) {
    state.phase = p;
    document.body.setAttribute('data-phase', p);
    $('#rlEntry').hidden = p !== 'entry';
    $('#rlJudge').hidden = p !== 'judge';
    $('#rlChat').hidden = p !== 'chat';
    window.scrollTo(0, 0);
  }

  /* ── 第一幕 ── */
  function renderEntry() {
    setPhase('entry');
    var known = $('#rlKnown');
    var charsEl = $('#rlChars');
    var list = [];
    if (window.DA_ARCHIVE) {
      list = DA_ARCHIVE.dossiers().filter(function (d) {
        return d.profile || d.times.threads > 0;
      }).slice(0, 6);
    }
    if (!list.length) { known.hidden = true; return; }
    known.hidden = false;
    charsEl.innerHTML = list.map(function (d) {
      var subBits = [];
      if (d.relation) subBits.push(d.relation);
      if (d.times.threads) subBits.push('传讯 ' + d.times.threads + ' 次');
      else if (d.times.readings) subBits.push('梦占 ' + d.times.readings + ' 次');
      else if (d.times.letters) subBits.push('信 ' + d.times.letters + ' 封');
      return '<button class="rl-char" type="button" data-pid="' + esc(d.profileId || '') +
        '" data-name="' + esc(d.name || '') + '">' +
        '<span class="rl-char__name">' + esc(d.name || '未确认的信号') +
        (d.times.threads ? '<i>已传讯</i>' : '<i>已连接</i>') + '</span>' +
        '<span class="rl-char__sub">' + esc(subBits.join(' · ') || '来自之前的连接') + '</span>' +
        '<span class="rl-char__go">直接连接 →</span>' +
        '</button>';
    }).join('');
    Array.prototype.forEach.call(charsEl.querySelectorAll('.rl-char'), function (b) {
      b.addEventListener('click', function () {
        SND.page();
        resumeCharacter(b.getAttribute('data-pid'), b.getAttribute('data-name'));
      });
    });
  }

  /* 直接连接已存在的角色：续上最近一次传讯 */
  function resumeCharacter(pid, name) {
    var threads = S.threads.list();
    var th = null;
    for (var i = 0; i < threads.length; i++) {
      var t = threads[i];
      if (pid && t.profileId === pid) { th = t; break; }
      if (!pid && name && t.link && t.link.subjectName === name) { th = t; break; }
    }
    if (!th) {
      th = S.threads.create({
        title: name ? ('与 ' + name + ' 的传讯') : '一段未命名的信号',
        profileId: pid || '',
        link: { subjectName: name || '', relation: '实时传讯', mode: 'relay' }
      });
    }
    state.thread = th;
    state.profileId = th.profileId || pid || '';
    state.name = th.link && th.link.subjectName ? th.link.subjectName : (name || '');
    openChat();
  }

  /* ── 第二幕 ── */
  function renderJudge() {
    setPhase('judge');
    var q = new URLSearchParams(location.search);
    var cardId = q.get('card') || '';
    var rev = q.get('rev') === '1';
    if (!D.byId(cardId)) {
      toast('没有找到那张牌，请重新抽一张');
      setTimeout(function () { location.href = DA_LINK ? DA_LINK.fix('relay.html') : 'relay.html'; }, 900);
      return;
    }
    var c = D.byId(cardId);
    state.pending = { card: cardId, rev: rev, initial: '' };

    var img = $('#jCardImg');
    img.src = (window.DA_TAROT_IMG && DA_TAROT_IMG[cardId]) || '';
    img.alt = c.cn;
    $('#jCard').classList.toggle('is-rev', rev);
    $('#jCardTag').textContent = c.cn + (rev ? ' · 逆位' : ' · 正位');
    $('#jActs').hidden = true;
    $('#jName').hidden = true;
    $('#jText').textContent = '';
    $('#jText').hidden = true;
    $('#jTyping').hidden = false;
    $('#jHint').textContent = '这张牌是今晚信号的源头。信号正在翻译中……';

    makeInitial({ id: cardId, rev: rev }).then(function (r) {
      state.pending.initial = r.text;
      $('#jTyping').hidden = true;
      var jt = $('#jText');
      jt.textContent = r.text;
      jt.hidden = false;
      $('#jActs').hidden = false;
      $('#jHint').textContent = '听——信号那头说话的人，像不像你心里想的那个 TA？';
    }).catch(function (e) {
      $('#jTyping').hidden = true;
      var detail = '';
      try { detail = (e && e.message) || JSON.stringify(e) || String(e); } catch (err) { detail = String(e); }
      $('#jHint').innerHTML = '信号翻译失败了（' + ET(e, '星海拥堵') + '）。' +
        '<br><span style="font-size:10px;opacity:.5;word-break:break-all">' +
        String(detail).replace(/[<>&]/g, function (c) { return { '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]; }) +
        '</span>';
      $('#jActs').hidden = false;
      var no = $('#jNo');
      no.querySelector('span').textContent = '重新抽一张牌，再试一次';
    });
  }

  /* ══ 星海勾勒候选 TA ══
     根据今晚的牌 + 她的描述，给出四个彼此不同的可能对象。 */
  function candidateSystem(cardId, rev, hint) {
    var c = D.byId(cardId) || {};
    return '你是「维度锚点」的高级占卜师，为一个人勾勒她今晚可能遇见的 TA。\n' +
      '【今晚的牌】' + (c.cn || '') + (rev ? ' · 逆位' : ' · 正位') + '\n' +
      '【她的描述】' + (String(hint || '').trim() || '（她没有描述，凭牌面自由发挥）') + '\n' +
      '给出恰好 4 个彼此不同的候选。每个候选是「一种气质类型」，不是一个具体的人。\n' +
      '字段：label 气质标签（2～6 字，如「安静内敛」「明朗松弛」「清冷疏离」「温润耐心」，不要写人名）；\n' +
      'height 身高（只给整数级别，如「一米八左右」「一米七左右」，不要精确数字）；\n' +
      'hair 发色（只写整体颜色，如「黑色」「栗色」「深棕」，不要写发根发梢碎发刘海）；\n' +
      'eyes 瞳色（只写大概颜色，如「深灰」「浅褐」「黑色」）；\n' +
      'vibe 一句话气质（不超过 16 字，只写气质，不写外貌细节）。\n' +
      '严禁出现：真实人名、精确身高数字、发型细节、脸型五官、衣着、故事情节、任何精细描写。\n' +
      '只输出一个 JSON 对象：{"candidates":[{"label":"","height":"","hair":"","eyes":"","vibe":""}]}';
  }

  /* 从模型返回里掏出候选：认英文键，也认中文键，也认直接给数组的情况 */
  function pickCandidates(j) {
    var arr = null;
    if (Array.isArray(j)) arr = j;
    else if (j && typeof j === 'object') {
      var keys = ['candidates', 'list', 'people', 'roles', 'characters', 'result', 'data'];
      for (var i = 0; i < keys.length; i++) {
        if (Array.isArray(j[keys[i]])) { arr = j[keys[i]]; break; }
      }
    }
    if (!arr) return [];
    var out = [];
    for (var i = 0; i < arr.length && out.length < 4; i++) {
      var c = arr[i] || {};
      var pick = function () {
        for (var k = 0; k < arguments.length; k++) {
          var v = c[arguments[k]];
          if (v !== undefined && v !== null && String(v).trim()) return String(v).trim();
        }
        return '';
      };
      /* 不用人名：只要气质标签 */
      var label = pick('label', '标签', '类型', '气质');
      var vibe = pick('vibe', 'oneLine', 'one_line', '一句话', '简介', 'desc');
      if (!label) label = vibe.slice(0, 6);
      if (!label) continue;
      out.push({
        label: label.slice(0, 8),
        height: pick('height', '身高', '身形').slice(0, 12),
        hair: pick('hair', '发色', 'hairColor').slice(0, 10),
        eyes: pick('eyes', '瞳色', 'eyeColor').slice(0, 10),
        vibe: vibe.slice(0, 30)
      });
    }
    return out;
  }

  function makeCandidates(cardId, rev, hint) {
    var sys = candidateSystem(cardId, rev, hint);
    function once(extra) {
      return callOracle([{ role: 'system', content: sys + (extra || '') }], { temperature: 1.05, maxTokens: 900 })
        .then(function (t) {
          return pickCandidates(parseJSON(t));
        });
    }
    /* 第一次失败就再来一次，并追加更严格的格式要求 */
    return once('').then(function (list) {
      if (list.length) return list;
      return once('\n注意：上一次输出无法解析。这次只输出一个 JSON 对象，键名必须是 candidates，数组里恰好 4 个对象，每个对象至少有 name。').then(function (list2) {
        return list2 || [];
      });
    });
  }

  function renderCandidates(list) {
    var box = $('#jCands');
    if (!box) return;
    if (!list || !list.length) {
      box.innerHTML =
        '<p class="rl-cands__none">星海一时想不出合适的人 —— 你自己写一位也很好。</p>' +
        '<button class="rl-cands__retry" type="button" id="jCandRetry">重新画一批</button>';
      return;
    }
    box.innerHTML = list.map(function (c, i) {
      var tags = [];
      if (c.height) tags.push('身高 ' + c.height);
      if (c.hair) tags.push('发色 ' + c.hair);
      if (c.eyes) tags.push('瞳色 ' + c.eyes);
      return '<button class="rl-cand" type="button" data-cand="' + i + '">' +
        '<b>' + esc(c.label) + '</b>' +
        (c.vibe ? '<em>' + esc(c.vibe) + '</em>' : '') +
        (tags.length ? '<span class="rl-cand__tags">' + tags.map(function (t) {
          return '<i>' + esc(t) + '</i>';
        }).join('') + '</span>' : '') +
        '</button>';
    }).join('');
  }

  function loadCandidates() {
    var box = $('#jCands');
    var hint = '';
    try { hint = ($('#jNameHint') && $('#jNameHint').value || '').trim(); } catch (e) {}
    if (box) box.innerHTML = '<p class="rl-cands__load" id="jCandLoad"><i></i><i></i><i></i></p>';
    if (state.pending) state.pending.candidates = [];
    var cardId = state.pending ? state.pending.card : '';
    var rev = state.pending ? state.pending.rev : false;
    return makeCandidates(cardId, rev, hint).then(function (list) {
      if (state.pending) state.pending.candidates = list;
      renderCandidates(list);
      var hint2 = $('#jCandHint');
      /* 失败时不再重复一句话：提示语由候选框里的那一行负责 */
      if (hint2 && list.length) hint2.textContent = '选一个最像的；都不合适就自己写一位。';
      return list;
    }).catch(function (e) {
      renderCandidates([]);
      var hint3 = $('#jCandHint');
      if (hint3) hint3.textContent = '星海这会儿没想出来（' + ET(e, '星海拥堵') + '）——你可以重画一批，也可以自己写一位。';
      return [];
    });
  }

  /* 选定候选后，按这个人的档案重写第一句话 */
  function makeOpening(cand) {
    var c = cand || {};
    var sys = '你是「维度锚点」里刚接通信号的那个人，正要开口说第一句话。\n' +
      '【这个人】' + [c.label ? '气质：' + c.label : '', c.height ? '身高：' + c.height : '',
        c.hair ? '发色：' + c.hair : '', c.eyes ? '瞳色：' + c.eyes : ''].filter(Boolean).join('；') + '\n' +
      '只说一句话，10～24 字，像刚接上信号时自然会说的第一句。不要引号、不要旁白、不要括号动作、不要 emoji。\n' +
      '不要像客服那样问候或反问"有什么可以帮你"，你就是这个人，直接开口。\n' +
      '只输出一个 JSON：{"text":"那句话"}';
    /* 追加一条 user 消息做角色锚：只给 system 时模型偶尔会跑成通用助手口吻 */
    var messages = [
      { role: 'system', content: sys },
      { role: 'user', content: '（信号刚接通。轮到你开口了。）' }
    ];
    return callOracle(messages, { temperature: 0.95, maxTokens: 120 })
      .then(function (t) {
        var raw = String(t || '').trim();
        /* 模型通道是 JSON 模式：优先按 {"text":"..."} 取，
           取不到再退回纯文本，避免把整段 JSON 显示给用户。 */
        var j = parseJSON(raw);
        var line = '';
        if (j && typeof j === 'object') {
          line = String(j.text || j.reply || j.content || j.message ||
            (Array.isArray(j.messages) ? j.messages[0] : '') || '').trim();
        }
        if (!line) {
          line = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
          var j2 = parseJSON(line);
          if (j2 && typeof j2 === 'object') line = String(j2.text || '').trim();
        }
        line = line.split('\n')[0].replace(/^["“「『]+|["”」』]+$/g, '').trim();
        /* 上游偶发会吐模板残渣（如 <abs_path>、//fill、{"text":...} 未闭合）：
           脏了就放弃重写，保留原来的开场白，绝不把乱码显示给用户。 */
        if (/[<>{}\\]{1,}|\/\//.test(line) || !/[一-龥]{4,}/.test(line)) return '';
        return line && line.length <= 60 ? line : '';
      })
      .catch(function () { return ''; });
  }

  /* 选定一个候选（或自己写的名字）→ 建档并进入传讯 */
  function startWithProfile(name, cand) {
    var initial = state.pending ? state.pending.initial : '';
    var p = confirmCharacter(name, initial, cand);
    var pid = p ? p.id : '';
    var nm = String(name || '').trim();
    var th = S.threads.create({
      title: nm ? ('与 ' + nm + ' 的传讯') : '一段未命名的信号',
      profileId: pid,
      link: { subjectName: nm, relation: '实时传讯', mode: nm ? 'relay' : 'unknown', profileId: pid }
    });
    if (initial) {
      S.threads.append(th.id, {
        role: 'ta', text: initial, initial: true,
        card: { id: state.pending.card, rev: state.pending.rev }
      });
      /* 候选角色的开场白按档案重写一次 */
      if (cand && (cand.name || cand.desc)) {
        makeOpening(cand).then(function (line) {
          if (!line) return;
          var t2 = S.threads.get(th.id);
          var ms = (t2 && t2.messages) || [];
          if (!ms.length) return;
          ms[0] = Object.assign({}, ms[0], { text: line });
          S.threads.patch(th.id, { messages: ms });
          if (state.thread && state.thread.id === th.id) { state.thread = S.threads.get(th.id); appendMsg(); }
        });
      }
    }
    state.thread = S.threads.get(th.id);
    state.profileId = pid;
    state.name = nm;
    openChat();
  }

  function judgeYes() {
    $('#jActs').hidden = true;
    var nameBox = $('#jName');
    nameBox.hidden = false;
    var manual = $('#jManual');
    if (manual) manual.hidden = true;
    var self = $('#jSelf');
    if (self) self.hidden = false;
    var input = $('#jNameInput');
    /* 预填：上次连接对象 */
    var pre = '';
    try {
      var s = JSON.parse(localStorage.getItem('DA_LINK_SESSION') || 'null');
      if (s && s.subjectName) pre = s.subjectName;
    } catch (e) {}
    if (pre && input) input.value = pre;
    loadCandidates();
  }

  function judgeNo() {
    SND.page();
    location.href = DA_LINK ? DA_LINK.fix('reading.html?mode=relay') : 'reading.html?mode=relay';
  }

  function judgeSkip() {
    /* 不选角色，直接传讯：信号保持匿名（和旧的临时连接一样） */
    var th = S.threads.create({
      title: '一段未命名的信号',
      link: { subjectName: '', relation: '实时传讯', mode: 'unknown' }
    });
    if (state.pending && state.pending.initial) {
      S.threads.append(th.id, {
        role: 'ta', text: state.pending.initial, initial: true,
        card: { id: state.pending.card, rev: state.pending.rev }
      });
    }
    state.thread = S.threads.get(th.id);
    state.profileId = '';
    state.name = '';
    openChat();
  }

  function judgeNameOk() {
    var name = ($('#jNameInput') && $('#jNameInput').value || '').trim();
    var detail = '';
    try { detail = ($('#jNameDetail') && $('#jNameDetail').value || '').trim(); } catch (e) {}
    var cand = (state.pending && state.pending.selected) || null;
    var extra = cand ? {
      label: cand.label, height: cand.height, hair: cand.hair, eyes: cand.eyes,
      traits: cand.label, desc: detail || ''
    } : (detail ? { desc: detail, traits: detail } : null);
    if (state.pending) state.pending.selected = null;
    startWithProfile(name, extra);
  }

  /* ── 第三幕：对话 ── */
  /* 每条讯息旁边的小牌签：牌面图 + 名字。牌只决定语气，不写进 TA 的正文。 */
  function cardChipHTML(card, mini) {
    if (!card || !card.id) return '';
    var c = D.byId(card.id) || {};
    var src = (window.DA_TAROT_IMG && DA_TAROT_IMG[card.id]) || '';
    var name = (c.cn || '') + (card.rev ? ' · 逆位' : ' · 正位');
    return '<span class="rl-card' + (mini ? ' rl-card--mini' : '') + '">' +
      (src ? '<img src="' + esc(src) + '" alt="" loading="lazy" decoding="async">' : '') +
      '<b>' + esc(name) + '</b>' +
      '</span>';
  }

  /* 情侣头像：自己与梦角各自从相册选的图，按梦角名匹配 */
  function avaSrc(isMe) {
    try {
      if (!window.DA_AUTH) return '';
      return isMe ? DA_AUTH.myImage() : DA_AUTH.charImage(state.name);
    } catch (e) { return ''; }
  }
  function avaHTML(isMe) {
    var src = avaSrc(isMe);
    if (src) {
      return '<span class="rl-msg__ava rl-msg__ava--img" aria-hidden="true">' +
        '<img src="' + String(src).replace(/"/g, '&quot;') + '" alt=""></span>';
    }
    return '<span class="rl-msg__ava" aria-hidden="true">' + (isMe ? '我' : '✦') + '</span>';
  }

  function msgHTML(m, showTime) {
    if (m.role === 'nudge') {
      return '<span class="rl-nudge">' + esc(String(m.text || '')) + '</span>';
    }
    var time = showTime
      ? '<p class="rl-msg__time">' + esc(fmtTime(m.at)) + '</p>' : '';
    var isMe = m.role === 'me';
    return time +
      '<span class="rl-msg rl-msg--' + (isMe ? 'me' : 'ta') + '">' +
      avaHTML(isMe) +
      '<span class="rl-msg__stack">' +
        cardChipHTML(m.card) +
        '<span class="rl-msg__bub">' + esc(m.text) + '</span>' +
      '</span>' +
      '</span>';
  }

  function fmtTime(ts) {
    return new Date(ts || Date.now()).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }

  var typingEl = null;
  function renderChat() {
    var listEl = $('#chatList');
    var msgs = (state.thread && state.thread.messages) || [];
    var html = '';
    var lastMin = -1;
    msgs.forEach(function (m, i) {
      var min = Math.floor((m.at || 0) / 60000);
      var show = i === 0 || min - lastMin > 3;
      lastMin = min;
      html += msgHTML(m, show);
    });
    listEl.innerHTML = html;
    listEl.scrollTop = listEl.scrollHeight;
  }

  function showTyping() {
    var listEl = $('#chatList');
    var div = document.createElement('span');
    div.className = 'rl-msg rl-msg--ta';
    div.innerHTML =
      avaHTML(false) +
      '<span class="rl-msg__bub rl-bub--typing"><i></i><i></i><i></i></span>';
    listEl.appendChild(div);
    typingEl = div;
    listEl.scrollTop = listEl.scrollHeight;
    var st = $('#chatState');
    if (st) st.textContent = '对方正在输入…';
  }
  function hideTyping() {
    if (typingEl) { typingEl.remove(); typingEl = null; }
    var st = $('#chatState');
    if (st) st.textContent = '信号稳定';
  }
  /* 等待期间先把牌轻轻浮出来：先感应到牌，再收到那句话。
     这样每条讯息有可见的「过程」，不会一瞬间整段出现。 */
  function revealTypingCard(card) {
    if (!typingEl || !card || !card.id) return;
    var bub = typingEl.querySelector('.rl-bub--typing');
    if (!bub || bub.querySelector('.rl-card--mini')) return;
    bub.classList.add('has-card');
    bub.insertAdjacentHTML('afterbegin', cardChipHTML(card, true));
    var listEl = $('#chatList');
    if (listEl) listEl.scrollTop = listEl.scrollHeight;
  }
  /* ── 连接节奏（学字卡传讯的「像真人」部分）──────────────────────
     已读 → 停顿 → 正在输入 → 出牌 → 一条或几条连发，间隔每次都不同。
     内容仍是抽牌之后生成的，节奏只负责让它像真的有人在那边。 */
  function replyPace() { return 9000 + Math.floor(Math.random() * 2200); }
  function readPace() { return 900 + Math.floor(Math.random() * 1300); }
  function betweenPace() { return 2800 + Math.floor(Math.random() * 2400); }
  function setChatState(t) { var st = $('#chatState'); if (st) st.textContent = t; }
  function markRead() { setChatState('已读'); }

  function showNudge() {
    if (!state.thread) return;
    /* 存成一条真正的记录：renderChat 会整屏重绘，
       只往 DOM 里塞临时元素的话，下一条消息一来就没了。 */
    S.threads.append(state.thread.id, {
      role: 'nudge', text: (state.name || 'TA') + ' 拍了拍你'
    });
    appendMsg();
  }

  /* 动作按钮在 TA 说话期间锁住，避免两条消息叠在一起 */
  function setActsDisabled(v) {
    var bar = $('#chatActs');
    if (!bar) return;
    [].slice.call(bar.querySelectorAll('.rl-act')).forEach(function (b) { b.disabled = !!v; });
  }

  /* 播放一整轮：第一条之前保持 9～11 秒的等待，之后按牌意决定的条数连发。
     done 收到 {silent, count, nudge}，调用方据此决定是否退费。 */
  function playReply(result, started, pace, done) {
    var items = (result && result.items) || [];
    var meta = (result && result.meta) || {};
    setActsDisabled(true);
    if (meta.nudge) showNudge();
    var wait = Math.max(700, pace - (Date.now() - started));
    var tTyping = setTimeout(showTyping, Math.floor(wait * 0.32));
    var tCard = setTimeout(function () {
      revealTypingCard(items[0] && items[0].card);
    }, Math.floor(wait * 0.58));
    setTimeout(function () {
      clearTimeout(tTyping);
      clearTimeout(tCard);
      hideTyping();
      if (!items.length) {
        setChatState(meta.nudge ? '已读' : '信号稳定');
        setActsDisabled(false);
        done && done({ silent: true, nudge: !!meta.nudge });
        return;
      }
      var i = 0;
      function next() {
        if (i >= items.length) {
          setChatState('信号稳定');
          setActsDisabled(false);
          done && done({ silent: false, count: items.length });
          return;
        }
        var rec = items[i++];
        S.threads.append(state.thread.id, { role: 'ta', text: rec.text, card: rec.card });
        appendMsg();
        SND.hover();
        if (i < items.length) {
          setChatState('对方正在输入…');
          setTimeout(next, betweenPace());
        } else {
          setChatState('信号稳定');
          setActsDisabled(false);
          done && done({ silent: false, count: items.length });
        }
      }
      next();
    }, wait);
  }

  /* 主动开口：她久没说话、而那边也安静了一阵时，TA 自己想起一件事。
     不扣次数，也不一定每次都发生——和真人一样，看心情。 */
  var proactiveTimer = null, lastProactiveAt = 0;
  function maybeProactive() {
    if (state.phase !== 'chat' || !state.thread || state.busy || document.hidden) return;
    var msgs = (state.thread.messages || []).filter(function (m) { return m.role !== 'nudge'; });
    if (!msgs.length || msgs[msgs.length - 1].role !== 'me') return;
    if (Date.now() - (msgs[msgs.length - 1].at || 0) < 100000) return;
    if (Date.now() - lastProactiveAt < 180000) return;
    if (Math.random() > 0.55) return;
    lastProactiveAt = Date.now();
    state.busy = true;
    setChatState('对方正在输入…');
    var started = Date.now();
    makeReply('', msgs, true).then(function (r) {
      playReply(r, started, replyPace(), function () { state.busy = false; });
    }).catch(function () {
      hideTyping();
      state.busy = false;
      setActsDisabled(false);
    });
  }
  function startProactive() {
    if (!proactiveTimer) proactiveTimer = setInterval(maybeProactive, 45000);
  }

  function appendMsg(rec) {
    state.thread = S.threads.get(state.thread.id);
    renderChat();
  }

  function sendMsg(text) {
    text = String(text || '').trim();
    if (!text || state.busy || !state.thread) return;

    /* 计费：前 3 条完全免费，不计入次数；从第 4 条起每 2 条扣 1 次
       （第 4、6、8… 条预扣，第 5、7… 条免费），次数归零立刻拦住。 */
    var A = window.DA_ACCESS;
    var seq = sentCount();
    var willCharge = (seq >= FREE_MSGS) && ((seq - FREE_MSGS) % 2 === 0);
    if (willCharge) {
      if (!A || !A.canUse()) { toast('剩余次数已用完，输入占卜码后可继续传讯。'); openGate(); return; }
      var c = A.consume();
      if (!c.ok) { toast(A.message(c)); openGate(); return; }
    }

    state.busy = true;
    state.retryText = text;
    $('#chatErr').hidden = true;
    S.threads.append(state.thread.id, { role: 'me', text: text });
    setSentCount(sentCount() + 1);
    refreshQuota();
    appendMsg();
    SND.flip();
    var input = $('#chatInput');
    input.value = '';
    input.style.height = 'auto';

    /* 先「已读」，再停顿，才进入输入中——这一步让对面像真的看到了。 */
    var readTimer = setTimeout(markRead, readPace());
    var started = Date.now();
    var pace = replyPace();
    makeReply(text, (state.thread.messages || []).slice(0, -1)).then(function (r) {
      playReply(r, started, pace, function (out) {
        clearTimeout(readTimer);
        state.busy = false;
        if (out.silent) {
          /* 牌意让 TA 已读不回：这一轮不算数，次数退回，别让人觉得付了钱什么都没等到。 */
          if (willCharge && A) A.refund();
          setSentCount(Math.max(0, sentCount() - 1));
          refreshQuota();
        } else {
          if (willCharge && A) A.settle();
          /* 这一轮真的说上话了 → 把它整理成一张星笺（可分享的条目） */
          try {
            if (window.DA_STARNOTE) {
              window.DA_STARNOTE.fromThread(S.threads.get(state.thread.id));
            }
          } catch (e) {}
        }
      });
    }).catch(function (e) {
      clearTimeout(readTimer);
      hideTyping();
      state.busy = false;
      setActsDisabled(false);
      /* 把原始错误留一份到云端：下次再有人失败，直接查库就知道原因 */
      try {
        var cc = window.DA_USERCODE && DA_USERCODE.client && DA_USERCODE.client();
        if (cc && cc.database && cc.database.rpc) {
          cc.database.rpc('da_err_log', {
            p_page: 'relay',
            p_msg: (e && (e.name || '') + ': ' + (e.message || '')) || String(e)
          }).catch(function () {});
        }
      } catch (err) {}
      /* 回复失败：这次不算发出去，扣的次数退回、发送计数也退回去。
         计数无条件回滚——不然免费的那几条失败后会被多算一条，导致后面该扣的不扣。 */
      if (willCharge && A) A.refund();
      setSentCount(Math.max(0, sentCount() - 1));
      refreshQuota();
      var err = $('#chatErr');
      /* 除了给人看的那句，把原始原因也留一行小字：
         远程排查全靠它，用户截一张图就能定位到具体是哪一步断的。 */
      var raw = '';
      try {
        raw = (e && e.message) || (typeof e === 'string' ? e : JSON.stringify(e));
      } catch (err) { raw = String(e); }
      raw = String(raw || '（没有返回错误原因）').slice(0, 90);
      $('#chatErrText').innerHTML = '信号在星海里中断了（' + ET(e, '未知原因') + '）' +
        (raw ? '<br><span style="font-size:10px;opacity:.55;word-break:break-all">' + raw
          .replace(/[<>&]/g, function (c) { return { '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]; }) +
          '</span>' : '');
      err.hidden = false;
    });
  }

  function retrySend() {
    var t = state.retryText;
    state.retryText = '';
    /* 失败的那条不再重发，只重新生成回复 */
    if (t) sendSilentRetry(t);
  }

  function sendSilentRetry(text) {
    if (state.busy || !state.thread) return;
    state.busy = true;
    $('#chatErr').hidden = true;
    var readTimer = setTimeout(markRead, readPace());
    var started = Date.now();
    var pace = replyPace();
    makeReply(text, (state.thread.messages || []).slice(0, -1)).then(function (r) {
      playReply(r, started, pace, function () {
        clearTimeout(readTimer);
        state.busy = false;
      });
    }).catch(function (e) {
      clearTimeout(readTimer);
      hideTyping();
      state.busy = false;
      setActsDisabled(false);
      /* 把原始错误留一份到云端：下次再有人失败，直接查库就知道原因 */
      try {
        var cc = window.DA_USERCODE && DA_USERCODE.client && DA_USERCODE.client();
        if (cc && cc.database && cc.database.rpc) {
          cc.database.rpc('da_err_log', {
            p_page: 'relay',
            p_msg: (e && (e.name || '') + ': ' + (e.message || '')) || String(e)
          }).catch(function () {});
        }
      } catch (err) {}
      var err = $('#chatErr');
      $('#chatErrText').textContent = '还是没能接上（' + ET(e, '未知原因') + '）。稍后再试试。';
      err.hidden = false;
    });
  }

  function openChat() {
    setPhase('chat');
    $('#chatName').textContent = state.name || '未确认的信号';
    /* 头部也把两颗头像并排亮出来 */
    (function () {
      var ta = avaSrc(false), me = avaSrc(true);
      var taEl = $('#chatAva'), meEl = $('#chatAvaMe');
      if (taEl) {
        taEl.classList.toggle('rl-chat__ava--img', !!ta);
        taEl.innerHTML = ta ? '<img src="' + String(ta).replace(/"/g, '&quot;') + '" alt="">' : '✦';
      }
      if (meEl) {
        meEl.hidden = !me;
        if (me) {
          meEl.classList.add('rl-chat__ava--img');
          meEl.innerHTML = '<img src="' + String(me).replace(/"/g, '&quot;') + '" alt="">';
        } else meEl.textContent = '我';
      }
    })();
    $('#chatErr').hidden = true;
    renderChat();
    setTimeout(function () { $('#chatInput').focus(); }, 120);
  }

  /* ── 信息弹层（关于这段信号）── */
  function openInfo() {
    var th = state.thread;
    if (!th) return;
    var msgs = (th.messages || []);
    var taCards = [];
    msgs.forEach(function (m) {
      if (m.role === 'ta' && m.card && m.card.id) {
        var c = D.byId(m.card.id);
        if (c && taCards.indexOf(c.cn) < 0) taCards.push(c.cn);
      }
    });
    var html = '<h3>关于这段信号</h3>' +
      '<p class="rl-info__k">连接对象</p>' +
      '<p class="rl-info__v">' + esc(state.name || '未确认的信号（匿名连接）') + '</p>' +
      '<p class="rl-info__k">开始于</p>' +
      '<p class="rl-info__v">' + new Date(th.at || Date.now()).toLocaleString('zh-CN') + '</p>' +
      '<p class="rl-info__k">往来</p>' +
      '<p class="rl-info__v">' + msgs.filter(function (m) { return m.role === 'me'; }).length +
      ' 条你的消息 · ' + msgs.filter(function (m) { return m.role === 'ta'; }).length + ' 条 TA 的回复</p>' +
      (window.DA_ARCHIVE
        ? '<p class="rl-info__k">TA 的档案</p>' +
          '<p class="rl-info__v">' +
          (DA_ARCHIVE.unlocked()
            ? (state.profileId || state.name
                ? '已经整理在档案室里。<br><em>特征、常说的话、占卜历史都在那面墙上。</em>'
                : '匿名信号没有名字，档案室暂时记不住 TA。')
            : '档案室还没有解锁（占卜与传讯满 3 次自动开放）。') +
          '</p>' +
          (DA_ARCHIVE.unlocked()
            ? '<a class="rl-info__go" href="' + (window.DA_LINK ? DA_LINK.fix('archive.html') : 'archive.html') + '">去档案室看 TA →</a>'
            : '') : '');
    $('#rlInfoBody').innerHTML = html;
    $('#rlInfo').hidden = false;
  }

  /* ════════════ 绑定与启动 ════════════ */
  function bind() {
    $('#jYes').addEventListener('click', function () { SND.hover(); judgeYes(); });
    $('#jNo').addEventListener('click', judgeNo);
    $('#jSkip').addEventListener('click', function () { SND.page(); judgeSkip(); });
    $('#jNameBack').addEventListener('click', function () {
      var manual = $('#jManual');
      var self = $('#jSelf');
      var cands = (state.pending && state.pending.candidates) || [];
      if (manual) manual.hidden = true;
      if (self) self.hidden = false;
      if (cands.length) return;                 /* 回到候选列表 */
      $('#jName').hidden = true;
      $('#jActs').hidden = false;
    });
    $('#jNameOk').addEventListener('click', function () { SND.page(); judgeNameOk(); });
    /* 动作：都不合适，自己写 */
    var selfBtn = $('#jSelf');
    if (selfBtn) selfBtn.addEventListener('click', function () {
      var manual = $('#jManual');
      if (manual) manual.hidden = false;
      selfBtn.hidden = true;
      var input = $('#jNameInput');
      setTimeout(function () { if (input) input.focus(); }, 80);
    });
    /* 动作：按她的描述重画一批 */
    var goBtn = $('#jCandGo');
    if (goBtn) goBtn.addEventListener('click', function () {
      SND.page();
      loadCandidates();
    });
    /* 动作：点一个候选 */
    var cands = $('#jCands');
    if (cands) cands.addEventListener('click', function (e) {
      var retry = e.target.closest && e.target.closest('.rl-cands__retry');
      if (retry) { SND.page(); loadCandidates(); return; }
      var b = e.target.closest && e.target.closest('.rl-cand');
      if (!b) return;
      var idx = Number(b.getAttribute('data-cand'));
      var list = (state.pending && state.pending.candidates) || [];
      var c = list[idx];
      if (!c) return;
      SND.page();
      /* 记住选中的这一位，接着请她自己起名字 */
      if (state.pending) state.pending.selected = c;
      var manual = $('#jManual');
      if (manual) manual.hidden = false;
      var self = $('#jSelf');
      if (self) self.hidden = true;
      var hint = $('#jCandHint');
      if (hint) hint.textContent = '就这一位了 —— 给 TA 起个名字吧（也可以留空）。';
      var input = $('#jNameInput');
      if (input) { input.value = ''; setTimeout(function () { input.focus(); }, 80); }
    });
    $('#jNameInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); judgeNameOk(); }
    });

    $('#chatBack').addEventListener('click', function () {
      SND.page();
      location.href = DA_LINK ? DA_LINK.fix('relay.html') : 'relay.html';
    });
    $('#chatSend').addEventListener('click', function () { sendMsg($('#chatInput').value); });
    var acts = $('#chatActs');
    if (acts) acts.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('.rl-act');
      if (!b) return;
      if (state.busy) { toast('等 TA 说完这一句'); return; }
      SND.hover();
      sendMsg(b.getAttribute('data-action') || '');
    });
    $('#chatRetry').addEventListener('click', retrySend);
    if ($('#rlQuota')) $('#rlQuota').addEventListener('click', openGate);
    if ($('#rlGateRedeem')) $('#rlGateRedeem').addEventListener('click', doRedeem);
    if ($('#rlGateSync')) $('#rlGateSync').addEventListener('click', syncUc);
    var gate = $('#rlGate');
    if (gate) gate.addEventListener('click', function (e) {
      if (e.target.closest('[data-gate-close]')) closeGate();
    });
    if ($('#rlGateCopy')) $('#rlGateCopy').addEventListener('click', function () {
      var t = 'liangyefei12345678';
      var done = function () { toast('微信号已复制'); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(t).then(done).catch(function () { toast(t); });
      } else toast(t);
    });
    $('#chatCardBtn').addEventListener('click', openInfo);
    $('#rlInfo').addEventListener('click', function (e) {
      if (e.target.closest('[data-info-close]')) $('#rlInfo').hidden = true;
    });

    var input = $('#chatInput');
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 760) {
        e.preventDefault();
        sendMsg(input.value);
      }
    });
    input.addEventListener('input', function () {
      input.style.height = 'auto';
      input.style.height = Math.min(108, input.scrollHeight) + 'px';
      $('#chatSend').disabled = !input.value.trim() || state.busy;
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('#rlInfo').hidden) $('#rlInfo').hidden = true;
    });
  }

  function boot() {
    if (window.DA_AUTH && window.DA_AUTH.init) window.DA_AUTH.init().catch(function () {});
    bind();
    refreshQuota();
    startProactive();
    var q = new URLSearchParams(location.search);
    if (q.get('fresh') === '1' && q.get('card')) {
      renderJudge();
    } else {
      renderEntry();
    }
    /* 云端同步把数据拉回本机后重画入口：
       「曾经接通过的信号」读的是本机 store，
       数据晚到时第一次渲染会是空的（尤其换设备/清缓存后）。 */
    document.addEventListener('da:sync', function () {
      try {
        var q2 = new URLSearchParams(location.search);
        if (q2.get('fresh') === '1' && q2.get('card')) renderJudge();
        else renderEntry();
      } catch (e) {}
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  return {
    state: state,
    send: sendMsg,
    entry: renderEntry,
    judge: renderJudge
  };
})();
