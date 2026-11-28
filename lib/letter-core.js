/* ══════════════════════════════════════════════════════════════════════
   DIMENSION ANCHOR · 星际通讯局信件生成核心
   从 server.js 抽出，供 Vercel 的 api/letter.js 复用：同一提示词、
   同一牌面校验、同一输出归一化。牌子只由服务端从 tarot-deck.js 补全，
   前端无法伪造牌名。
   ══════════════════════════════════════════════════════════════════════ */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const LETTER_SPREAD = {
  key: 'letter',
  cn: '书信牌阵',
  slots: [
    { n: 1, cn: '落笔的此刻',   en: 'The Moment',              d: '写信人此刻在做什么、处于什么状态' },
    { n: 2, cn: '你此刻的样子', en: 'You',                     d: '收信人在写信人眼里的样子' },
    { n: 3, cn: '我们之间',     en: 'Between Us',              d: '关系此刻的真实状态' },
    { n: 4, cn: '没说出口的',   en: 'Unsaid',                  d: '张力、隐瞒、尚未承认的部分' },
    { n: 5, cn: '想让你知道的', en: 'What I Need You to Know', d: '这封信真正要说的那一句' },
    { n: 6, cn: '信末的余温',   en: 'The Last Warmth',         d: '收尾姿态，留给对方的东西' },
    { n: 7, cn: 'TA 的犹豫',    en: 'The Hesitation',          d: 'TA 没说出口的那层迟疑' },
    { n: 8, cn: '藏在牌里的答案', en: 'The Hidden Answer',     d: '牌面替 TA 藏着的那句话' },
    { n: 9, cn: '这封信的落点',  en: 'Where It Lands',          d: '这封信最终要落在哪件事上' }
  ],
  byLength: { short: [1, 3, 5], standard: [1, 2, 3, 4, 5], deep: [1, 2, 3, 4, 5, 6],
              incoming: [1, 2, 3, 4, 5, 6, 7, 8, 9] }
};

let TAROT = null;
(function loadTarotDeck() {
  try {
    const vm = require('vm');
    const src = fs.readFileSync(path.join(ROOT, 'assets', 'js', 'tarot-deck.js'), 'utf8');
    const sandbox = { window: {} };
    vm.runInNewContext(src, sandbox, { filename: 'tarot-deck.js' });
    TAROT = sandbox.window.DA_TAROT || null;
    if (!TAROT || !TAROT.all || TAROT.all.length !== 78) throw new Error('牌表结构异常');
  } catch (e) {
    TAROT = null;
    console.warn('  [letters] 牌表载入失败，信件无法校验牌面：' + e.message);
  }
})();

function spreadSlots(length) {
  const ns = LETTER_SPREAD.byLength[length] || LETTER_SPREAD.byLength.standard;
  return ns.map((n) => LETTER_SPREAD.slots.find((s) => s.n === n));
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

/* 服务端备用抽牌：客户端没送牌时自己抽（接口对 curl 也成立） */
function drawCards(length) {
  if (!TAROT) return [];
  const pool = shuffle(TAROT.all);
  return spreadSlots(length).map((slot, i) => ({
    slot: slot.n,
    id: pool[i].i,
    orient: crypto.randomInt(2) ? 'reversed' : 'upright'
  }));
}

/* 客户端传来的牌 → 权威牌面事实；不合格整组重抽，绝不让半副牌进入提示词 */
function cardFacts(cards, length) {
  if (!TAROT) return [];
  const slots = spreadSlots(length);
  const list = Array.isArray(cards) ? cards.slice(0, 6) : [];
  if (list.length !== slots.length) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const c = TAROT.byId(String(list[i] && list[i].id || ''));
    if (!c || seen.has(c.i)) return [];
    seen.add(c.i);
    const slot = slots[i];
    const rev = /^(rev|reversed|逆)/i.test(String(list[i].orient || ''));
    out.push({
      slot: slot.n, pos: slot.cn, posDesc: slot.d,
      id: c.i, cn: c.cn, en: c.en,
      orient: rev ? '逆位' : '正位',
      kw: (rev ? c.kr : c.ku) || [],
      meaning: rev ? c.rev : c.up,
      love: c.love || '', sym: c.sym || ''
    });
  }
  return out;
}

function resolveCards(cards, length) {
  const ok = cardFacts(cards, length);
  if (ok.length) return ok;
  return cardFacts(drawCards(length), length);
}

/* ══ 提示词 ══════════════════════════════════════════════════════════ */

const CORE = require('./interpret-core');
/* 提示词/构造器/输出检测与 api/interpret.js（Vercel）共用同一份核心模块，
   本地与线上同一文案、同一校验（传讯师身份框架 2026-11-28 版）。 */
const { CHARTER, BASE, RULES, SCHEMA, MODE_A, MODE_B, modeFor, cardsBlock, contextBlock,
        interpretPrompt, askPrompt, chatPrompt,
        normalizeChapters, auditChapters, CH_ORDER, CH_TITLE, CH_NO } = CORE;

/* ══ 星际通讯局 · 信件提示词引擎 ══════════════════════════════════ */

const LETTER_CHARTER = `这是「梦女向」角色信件：写信人（梦角）是用户所代入关系里的那个角色本人，收信人（梦女）就是读者本人——「你」。
你要以梦角的第一人称，写一封只属于你们两个人的私信：语气、称呼、世界观与用词必须是这个人会用的，不能是通用温柔人格。
信件是文学创作，不是现实角色发来的真实回应；但正文里绝不能出现「作为 AI」「根据设定」「梦向」这类元叙述。`;

const LETTER_RULES = `
写作规则：
1. 你就是这个角色在写信，不是旁白、不是客服、不是情感博主。禁止通用安慰话术、心理科普、「希望这封信能帮到你」这类话。
2. 开场直接进入角色此刻的具体情境（时间、地点、正在做的事），不要「亲爱的朋友」这类通用称呼；用角色会用的方式称呼「你」。
3. 至少两处只属于你们两个人的具体细节：物件、动作、未说完的话、身体感受。可以写角色自己的日常与观察，但不得虚构用户没提供过的重大事件或设定。
4. 情感要具体、有重量，可以有克制的占有、担心、调侃或沉默；不要反复说「我想你」「我爱你」，不要把「我永远陪着你」当落点。
4b. 这封信最重要的底色：结合牌意分析用户此刻的现状、TA 此刻的状态、以及你们关系的形状——
    牌意必须真实参与，不能只做背景装饰；让这是一封带着爱的信（爱不越界，遵守关系阶段分寸），
    让收信人读完觉得「TA 真的看见了我最近的样子」。
5. 不同角色必须读起来是不同的人：句式长短、用词、称呼、是否直白，全部由角色性格决定。
   严禁 OOC，拒绝流水线式的乙女套路；冷冽的人不写粘腻甜话，傲娇的人不突然温顺。
   情感可以有重量，但不用 emoji、网络流行语，不写舞台动作括号描写（如「（拉住你的手）」）。
5b. 真实有重量：若这段关系里有距离、迟疑或未解的结，诚实写进去，不强行粉饰成圆满，不编造虚假承诺。
6. 有自然推进：当下的场景 → 一句话把你们连起来 → 没说完的心事 → 一个具体的落点 → 符合角色的收尾（署名用角色自己的名字或称呼）。
7. 中文写作；只输出 JSON，不要 Markdown 代码块，不要解释。
8. 你会收到一份「内核」。它是这封信的骨架，不是素材库：
   · 每一张牌至少要落成一个具体细节或一次转折；落不进去的牌就是没读，不是可选项。
   · 牌位顺序就是信的推进顺序：开场场景 → 你 → 我们之间 → 没说出口的 → 落点 → 收尾。
   · 核心张力必须落在具体的一件事、一个动作，或一句没说完的话上，不许抽象成「我们之间有些误会」「最近发生了很多事」。
   · 「没说出口的」要有克制的停顿：角色可以绕开、可以只写一半、可以突然转去写别的。
9. 正文里绝不出现：牌名、「牌面」「抽到」「正位 / 逆位」「象征」「塔罗」这些词，也不许把内核的条目直接抄成句子。内核只决定「写什么」，句子必须是角色自己的口吻。
   （例外：角色本人的世界观里就会说「命运」这类词时，允许按他的说法用。）
10. 长度是硬指标：短笺正文 100–200 字，标准 300–600 字，深度长信 600–1000 字，不含称呼与署名。
    不足下限说明牌意还没展开——补具体场景与动作，不要用形容词凑数。
11. 正文结尾不要再写一遍署名或日期——署名只放在 signature 字段，正文最后一句应该落在画面或动作上。`;

const LETTER_SCHEMA = `
输出结构（严格遵守）：
{"title":"信件标题（12 字内）","greeting":"开头称呼（一行）","body":"信件正文（段落之间用两个换行分隔）","signature":"角色署名（一行）","mood":"情绪标签（2–6 字）","letterType":"信件主题"}
注意：JSON 字符串里不能出现真实换行，段落分隔必须写成转义的 \\n\\n。

正文结构指导（自然融入行文，不要机械分段，不要标注序号）：
① 以角色此刻的具体场景开场；② 出现只属于你们的细节；③ 说出平时没说出口的那句话；④ 一个具体的落点（不要空泛承诺）；⑤ 按角色性格收尾。`;

const LETTER_LEN = {
  short:    '短笺：正文约 100–200 字',
  standard: '标准信件：正文约 300–600 字',
  deep:     '深度长信：正文约 600–1000 字'
};

/* ── 第一段：牌面底稿师（内部，产物永不返回给用户）───────────── */

const KERNEL_SYSTEM = `你是 DIMENSION ANCHOR 星际通讯局的「牌面底稿师」。
你的产出不会被用户看到：它是给信件作者的结构化底稿，不是成品文字。
你只做两件事：把真实牌面读成一个可写的内核；把内核拆成这封信必须经过的节点。

硬性规则：
1. 牌名、正逆位、牌位由系统给出。绝不改动、不新增、不省略、不调整顺序。
2. 逆位不作凶兆。逆位读作：被按住、延迟、尚未承认、说不出口的部分。
3. 只给「可写的具体物象」——物件、动作、身体感受、空间里的声音与光。
   禁止抽象名词堆砌（命运、能量流动、灵魂共鸣、宇宙的安排 之类一律不许出现）。
4. 不写成品句子，不写抒情散文，不替信件作者落笔。
   你的每一句都必须是「给人照着写」的提示，不能被直接抄进信里。
5. 每张牌必须回答三件事：它在信里承担什么功能 / 它提供的具体细节 / 它让叙事往哪转。
6. 必须找出这组牌的核心张力（两个相反的力量），并指出这封信「最该说、却最难说出口的那一句」的语义——说明意思，不要写成台词。
7. 不给建议、不做心理诊断、不承诺结果、不解释塔罗体系。
8. 中文写作；只输出 JSON，不要 Markdown 代码块，不要任何解释。`;

const KERNEL_SCHEMA = `
输出结构（严格遵守）：
{
  "spine": "这封信真正在说什么（25–45 字，一句判断，不是抒情）",
  "tension": { "a": "一股力量", "b": "相反的力量", "where": "张力落在哪件具体的事上" },
  "cards": [ { "slot": 1, "pos": "落笔的此刻", "card": "牌名", "orient": "正位或逆位",
               "fn": "在信里承担什么功能", "detail": "可写进信的具体物象", "turn": "它把叙事推向哪里" } ],
  "unsaid": "最该说却最难说出口的那一句（说明语义，不写成台词）",
  "lexicon": ["3–6 个可以出现在这封信里的具体物件 / 动作 / 感官"],
  "arc": ["开场落在哪个场景", "中段在哪一句转折", "结尾停在什么动作或画面上"],
  "avoid": ["这封信不该出现的表达，2–3 条，针对这组牌"]
}`;

function kernelPrompt(ctx, facts) {
  const L = [];
  L.push('【这封信】性质：' + (ctx.kind === 'daily' ? '今日星际来信（更轻、更短，像随信附上的一张星笺）' : '正式信件') +
    '｜主题：' + (ctx.theme || '未指定') + '｜长度档：' + (ctx.length || 'standard'));
  if (ctx.profile) {
    L.push('【写信人】角色档案（其性格与语言习惯决定这封信的语气）：' + ctx.profile);
  } else if (ctx.charName) {
    L.push('【写信人】' + ctx.charName + '（用户临时设定：' + (ctx.charDesc || '无更多设定') + '）');
  } else {
    L.push('【写信人】未指定角色：星辰——夜里值班、替人看星星的那一个，不要虚构具体人物经历。');
  }
  L.push('【关系】' + (ctx.relation || '未指定') + (ctx.background ? '；背景：' + ctx.background : '') +
    (ctx.profileRel ? '；档案中的关系背景：' + ctx.profileRel : ''));
  if (ctx.note) L.push('【用户这次想说的】' + ctx.note);
  if (ctx.contextRecent) L.push('【你们最近的故事（只作理解底色，绝不照抄进内核）】\n' + ctx.contextRecent);
  L.push('');
  L.push('【真实抽出的牌（不许改动）】');
  facts.forEach((c) => {
    L.push(c.slot + '. 牌位「' + c.pos + '」（' + c.posDesc + '）：《' + c.cn + '》 ' + c.en + ' · ' + c.orient);
    L.push('   可用牌意：' + String(c.meaning || '').trim());
    L.push('   关键词：' + (c.kw || []).join('、') + '｜关系向：' + String(c.love || '').trim());
    L.push('   象征物：' + String(c.sym || '').trim());
  });
  L.push('');
  L.push('【本次要写的牌位顺序】' + facts.map((c) => c.slot + ' ' + c.pos).join(' → '));
  L.push('请按输出结构给出内核 JSON。');
  return {
    system: KERNEL_SYSTEM + '\n' + BASE + '\n' + KERNEL_SCHEMA, user: L.join('\n')
  };
}

function kernelBlock(kernel) {
  if (!kernel) return '';
  const t = kernel.tension || {};
  const L = [];
  if (kernel.spine) L.push('这封信在说：' + kernel.spine);
  if (t.a || t.b) L.push('核心张力：' + (t.a || '') + ' ↔ ' + (t.b || '') + (t.where ? '（落在：' + t.where + '）' : ''));
  (kernel.cards || []).forEach((c) => {
    L.push('· 第' + c.slot + '位「' + c.pos + '」《' + c.card + '》' + (c.orient || '') +
      ' — 功能：' + (c.fn || '') + '；细节：' + (c.detail || '') + '；转折：' + (c.turn || ''));
  });
  if (kernel.unsaid) L.push('最该说却没说出口的：' + kernel.unsaid);
  if ((kernel.lexicon || []).length) L.push('可用物象：' + kernel.lexicon.join('、'));
  if ((kernel.arc || []).length) L.push('推进：' + kernel.arc.join(' → '));
  if ((kernel.avoid || []).length) L.push('避免：' + kernel.avoid.join('；'));
  return L.join('\n');
}

function letterPrompt(ctx, facts, kernel) {
  const L = [];
  L.push('【收信人与角色】');
  L.push('视角：以角色第一人称写给「你」（用户本人 / 梦女）；不要第三人称叙述，不要写「她」。');
  if (ctx.profile) {
    L.push('角色档案（严格遵循其性格与语言习惯）：' + ctx.profile);
  } else if (ctx.charName) {
    L.push('角色名称：' + ctx.charName + '（用户临时设定：' + (ctx.charDesc || '无更多设定') + '）');
  } else {
    L.push('未指定角色：写一封来自「星辰」的梦向信件——星辰是夜里值班、替人看星星的那一个，写给「你」，署名用星辰、夜风一类意象，不要虚构具体人物经历。');
  }
  L.push('【关系】类型：' + (ctx.relation || '未指定') + (ctx.background ? '；背景：' + ctx.background : ''));
  if (ctx.profileRel) L.push('档案中已保存的关系背景（可与本次背景互补，冲突时以本次为准）：' + ctx.profileRel);
  L.push('【信件主题】' + (ctx.theme || '未指定'));
  L.push('【情绪氛围】' + (ctx.mood || '由角色性格决定') + '（氛围只作底色，不得覆盖角色原有性格）');
  if (ctx.note) L.push('【用户这次想对 TA 说的】' + ctx.note);
  if (ctx.contextRecent) L.push('【你们最近的故事（只作理解底色，绝不照抄进正文）】\n' + ctx.contextRecent);
  L.push('【正文长度】' + (LETTER_LEN[ctx.length] || LETTER_LEN.standard) + '；长度是硬指标，不为凑字数重复表达。');
  if (ctx.kind === 'daily') L.push('【性质】今日星际来信：比正式信件更轻、更短，像随信附上的一张星笺。');
  if (facts && facts.length) {
    L.push('');
    L.push('【内核｜这是骨架，不是素材，正文里一个字都不许外露】');
    L.push(kernelBlock(kernel) || '（内核缺失，按牌位顺序自行推进）');
    L.push('牌位顺序：' + facts.map((c) => c.slot + ' ' + c.pos).join(' → '));
    L.push('每一张牌至少落成一个具体细节或一次转折；落不进去的牌就是没读。');
  }
  return {
    system: LETTER_CHARTER + '\n' + BASE + '\n' + LETTER_RULES + '\n' + LETTER_SCHEMA,
    user: L.join('\n')
  };
}

/* ── 第三段：审稿（可选；deep 必开）─────────────────────────── */

const REVIEW_SYSTEM = `你是 DIMENSION ANCHOR 星际通讯局的信件审稿人。你只判断，不改写。
评分维度（每项 0–5 分）：
voice     像不像这个角色本人写的（不是通用温柔人格、不是客服、不是情感博主）
fidelity  内核里的每个牌位是否真的落成了具体细节或一次转折（有一条没落地就扣分）
concrete  是否落在具体的物、动作、场景上，而不是抽象抒情
length    与要求的档位比对：短笺低于 90 字、标准低于 280 字、深度长信低于 560 字，判为不通过，
          并在 issues 里写「正文偏短，牌意还没展开」，说明该补哪几张牌的细节。
硬性否决（任意一条命中即 pass=false）：
· 正文出现牌名、「牌面」「抽到」「正位/逆位」「塔罗」「象征」等外露词；
· 出现「作为 AI」「根据设定」这类元叙述；
· 讲道理、给建议、心理科普，或用「我会永远陪着你」式空泛承诺当落点。
只输出 JSON：{"pass":true,"scores":{"voice":0,"fidelity":0,"concrete":0,"length":0},"issues":["具体问题，最多 3 条，每条一句话"]}`;

function reviewPrompt(ctx, facts, kernel, letter) {
  return {
    system: REVIEW_SYSTEM,
    user: [
      '【长度要求】' + (LETTER_LEN[ctx.length] || LETTER_LEN.standard),
      '【角色】' + (ctx.charName || '星辰') + (ctx.profile ? '；档案：' + ctx.profile : ''),
      '【内核】',
      kernelBlock(kernel),
      '【牌位】' + facts.map((c) => c.slot + ' ' + c.pos + '《' + c.cn + '》' + c.orient).join('；'),
      '',
      '【待审的信】',
      '标题：' + (letter.title || ''),
      '称呼：' + (letter.greeting || ''),
      '正文：' + (letter.body || ''),
      '署名：' + (letter.signature || ''),
      '',
      '请判断这封信能不能送出去。'
    ].join('\n')
  };
}

/* ══ 校验：元叙述 / 牌面外露词 / 长度 ══════════════════════════════
   牌名不在黑名单里——「月亮」「太阳」「星星」本身是正常词；
   只拦那些会暴露「这封信是由牌写出来的」痕迹。 */

const LETTER_BANNED = ['牌面', '牌阵', '抽到', '抽出了', '正位', '逆位', '塔罗',
  '这张牌', '牌意', '象征意义', '作为 AI', '作为AI', '根据设定', '梦向'];

function bannedHit(text) {
  const s = String(text || '');
  for (let i = 0; i < LETTER_BANNED.length; i++) {
    if (s.indexOf(LETTER_BANNED[i]) >= 0) return LETTER_BANNED[i];
  }
  return '';
}

/* 校验 + 归一化；不通过返回错误字符串，通过返回 null
   ctx 兼容两种形态：'short' 字符串 或 { length: 'short' } 对象 */
function validateLetter(j, ctx) {
  if (!j || typeof j !== 'object') return '返回不是对象';
  const body = String(j.body || '').trim();
  if (body.length < 40) return '正文过短';
  const len = (typeof ctx === 'string' ? ctx : (ctx && ctx.length)) || 'standard';
  const min = { short: 75, standard: 220, deep: 450 }[len] || 220;
  if (body.length < min) return '正文明显短于所选长度（' + body.length + ' 字，下限 ' + min + '）';
  if (!String(j.title || '').trim()) return '缺少标题';
  if (!String(j.signature || '').trim()) return '缺少署名';
  const hit = bannedHit(body + ' ' + String(j.greeting || ''));
  if (hit) return '正文出现了不该外露的词：' + hit;
  return null;
}

function normalizeLetter(j, ctx) {
  return {
    title: String(j.title || '').trim().slice(0, 30),
    greeting: String(j.greeting || '').trim().slice(0, 40),
    body: String(j.body || '').trim(),
    signature: String(j.signature || '').trim().slice(0, 30),
    mood: String(j.mood || '').trim().slice(0, 10),
    letterType: String(j.letterType || ctx.theme || '').trim().slice(0, 20)
  };
}


module.exports = {
  kernelPrompt, letterPrompt, validateLetter, normalizeLetter,
  resolveCards, cardFacts, spreadSlots, LETTER_SPREAD
};
