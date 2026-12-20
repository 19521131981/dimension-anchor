#!/usr/bin/env node
/**
 * 候选 TA 生成验收：用户「什么都没输入」时，仅凭牌意能否稳定给出四个选项。
 * 提示词直接取自线上 relay.js 的 candidateSystem，确保测的就是线上那套。
 *
 * 用法：node migration/tests/candidate-gen.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const RELAY = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'site/assets/js/relay.js');
const src = fs.readFileSync(RELAY, 'utf8');

/* 从线上文件里原样抽出函数（跳过字符串里的花括号，避免截断） */
function extractFn(name) {
  const i = src.indexOf('function ' + name);
  if (i < 0) throw new Error('relay.js 里找不到 ' + name);
  let depth = 0, started = false, q = null;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (q) {
      if (c === '\\') { j++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') { depth++; started = true; }
    else if (c === '}') { depth--; if (started && depth === 0) return src.slice(i, j + 1); }
  }
  throw new Error('函数未正常闭合');
}
/* 线上那份容错解析也要一起测，保证测的是真正上线的那段代码 */
const pickCandidates = new Function(extractFn('pickCandidates') + '; return pickCandidates;')();
const parseJSON = new Function(extractFn('parseJSON') + '; return parseJSON;')();
const D = { byId: (id) => ({ cn: id }) };
const candidateSystem = new Function('D', extractFn('candidateSystem') + '; return candidateSystem;')(D);

/* 线上真实卡片名（取自 tarot-deck.js） */
const cards = ['愚者', '魔术师', '女祭司', '皇后', '恋人', '战车', '力量', '隐士', '命运之轮', '塔'];

async function ask(cardCn, rev, hint) {
  const sys = candidateSystem(cardCn, rev, hint);
  const res = await fetch('https://www.dimanchor.xyz/api/relay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'system', content: sys }], raw: true, temperature: 1.05, maxTokens: 640 })
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.ok) return { error: (j && j.error) || ('HTTP ' + res.status) };
  const list = pickCandidates(parseJSON(String(j.text || '')));
  if (!list.length) return { error: '解析不出候选', raw: String(j.text || '').slice(0, 120) };
  return { list };
}

const rows = [];
let pass = 0, fail = 0;
console.log('══ 用户未输入任何描述，仅凭牌意 ══\n');
for (const cn of cards) {
  for (const rev of [false, true]) {
    const t0 = Date.now();
    const r = await ask(cn, rev, '');
    const ms = Date.now() - t0;
    if (r.error) {
      fail++; rows.push({ 牌: cn + (rev ? '·逆' : '·正'), 结果: '失败：' + r.error, 耗时: ms + 'ms' });
      continue;
    }
    const list = r.list;
    const noEmoji = !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(JSON.stringify(list));
    const okCount = list.length === 4;
    const labels = list.map(c => String(c.label || '').trim()).filter(Boolean);
    /* 粗颗粒：没有姓名、没有精确身高数字、颜色不超 10 字 */
    const noName = list.every(c => !c.name);
    const noPrecise = list.every(c => !/\d/.test(String(c.height || '')) && !/\d/.test(String(c.hair || '')));
    const coarse = list.every(c => String(c.hair || '').length <= 10 && String(c.eyes || '').length <= 10);
    const ok = okCount && labels.length === 4 && noEmoji && noName && noPrecise && coarse;
    ok ? pass++ : fail++;
    rows.push({
      牌: cn + (rev ? ' · 逆位' : ' · 正位'),
      结果: ok ? `${labels.length} 个候选` : `异常（${list.length} 个 / 标签${labels.length}）`,
      候选: labels.join('、'),
      细节: list.map(c => [c.height,c.hair,c.eyes].filter(Boolean).join('/')).join(' | '),
      耗时: ms + 'ms'
    });
  }
}
console.table(rows);
console.log('\n通过 ' + pass + ' / ' + (pass + fail));

/* 对照：带描述时是否更贴（同一张牌） */
const withHint = await ask('隐士', false, '三十岁上下，温和寡言，喜欢在雨天散步');
console.log('\n══ 对照组：带描述（隐士）══');
if (withHint.error) console.log('失败：' + withHint.error);
else (withHint.list || []).forEach(c => console.log(' -', c.label, '|', c.height, '|', c.hair, '|', c.eyes, '|', c.vibe));
