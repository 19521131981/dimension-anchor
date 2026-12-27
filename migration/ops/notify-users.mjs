#!/usr/bin/env node
/**
 * 批量给老用户发站内提醒（队列式）。
 *
 * 背景：传讯记录一直只存在用户自己的浏览器 localStorage 里，从没上过云。
 *       老用户换设备或清缓存后，档案室里的传讯记录就没了。
 *       这条工具给「用过站点」的老用户发一条站内提醒，
 *       告诉他们「打开一次网站，记录就会存到云端」。
 *
 * 名单怎么来的（服务器看不到 localStorage，只能用代理信号）：
 *   · 写过手写信（letters.direction='out'）—— 用户主动玩过
 *   · 领过充值（da_code_grant_claims）—— 付费用户
 *   两者取并集，且只算迁移过来的老用户（user_id 不是 da_ 前缀）。
 *
 * 用法：
 *   node migration/ops/notify-users.mjs --dry          # 只看名单，不写
 *   node migration/ops/notify-users.mjs --title "标题" --body "正文"
 *   node migration/ops/notify-users.mjs --file body.txt
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const envFile = path.join(BASE, 'vercel-env.txt');
const envMap = {};
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
  if (m && m[2]) envMap[m[1]] = m[2];
}
const TOKEN = envMap.OPS_TOKEN || '';
const API = 'https://www.dimanchor.xyz/api/da-v2?r=ops.bootstrap';

/* ── 默认文案 ───────────────────────────────────────────────── */
const DEFAULT_TITLE = '你的传讯记录，我们替你收好了';
const DEFAULT_BODY =
  '之前你在这里的每一次传讯、每一封信，都只存在那台设备的浏览器里——' +
  '换个设备或清一次缓存，就会消失。<br><br>' +
  '现在它们已经可以存到云端了。<b>只要你现在打开一次网站</b>，' +
  '你在这台设备上的记录就会自动上传，之后换手机、清缓存，' +
  '打开档案室都还在。<br><br>' +
  '这件事不用你做什么，只是希望你在方便的时候回来一次。';

async function ops(sql, params) {
  const r = await fetch(API + '&token=' + TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ops-token': TOKEN },
    body: JSON.stringify({ sql: [sql], params: params || [] })
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error('SQL 失败: ' + JSON.stringify(j).slice(0, 300));
  return j.done[0].sample || [];
}

/* ── 名单 ───────────────────────────────────────────────────── */
/* 老用户 = 迁移过来的那些，user_id 是旧库的雪花 ID（不是 da_ 开头的）。
   用 LEFT(uid,3) <> 'da_' 判断，不用 LIKE —— LIKE 里的 '_' 是单字符通配，
   会把 da_xxx 的新用户也匹配进来。

   ★ 关键：ops.bootstrap 通道只返回前 5 行 sample，
     所以名单必须用 string_agg 打包成一行一次取回，不能指望 rows 全量。 */
const LIST_SQL = `WITH act AS (
  SELECT DISTINCT l.user_id AS uid FROM letters l
   WHERE l.direction = 'out' AND LEFT(l.user_id, 3) <> 'da_'
  UNION
  SELECT DISTINCT cl.owner_id FROM da_code_grant_claims cl
   WHERE LEFT(cl.owner_id, 3) <> 'da_'
), agg AS (
  SELECT a.uid,
         u.phone, u.email,
         (SELECT count(*)::int FROM letters l WHERE l.user_id = a.uid) AS letters_n,
         (SELECT count(*)::int FROM da_code_grant_claims cl WHERE cl.owner_id = a.uid) AS claims_n,
         (SELECT string_agg(c.code, ',') FROM da_user_codes c WHERE c.owner_id = a.uid) AS codes
  FROM act a LEFT JOIN da_users u ON u.id = a.uid
)
SELECT string_agg(
  json_build_object('uid', uid, 'phone', phone, 'email', email,
                    'letters_n', letters_n, 'claims_n', claims_n, 'codes', codes)::text,
  E'\\n' ORDER BY letters_n DESC, claims_n DESC
) AS pack FROM agg`;

/* ── 参数 ───────────────────────────────────────────────────── */
const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
function opt(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
}
const title = opt('--title', DEFAULT_TITLE);
let body = DEFAULT_BODY;
const fileIdx = argv.indexOf('--file');
if (fileIdx >= 0 && fs.existsSync(argv[fileIdx + 1])) {
  body = fs.readFileSync(argv[fileIdx + 1], 'utf8').trim();
}
/* 批次号：同一天重跑不会重复堆积 */
const batch = opt('--batch', new Date().toISOString().slice(0, 10));
const tag = 'legacy-cloud-nudge';

(async () => {
  const pack = await ops(LIST_SQL);
  const raw = (pack[0] && pack[0].pack) || '';
  const rows = raw ? raw.split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  console.log('目标老用户：' + rows.length + ' 人');
  const stats = {
    withPhone: rows.filter(r => r.phone).length,
    withEmail: rows.filter(r => r.email).length,
    withCode: rows.filter(r => r.codes).length
  };
  console.log('  有手机号 ' + stats.withPhone + ' · 有邮箱 ' + stats.withEmail + ' · 有占卜码 ' + stats.withCode);

  if (dry) {
    console.log('\n（试运行，不写入）名单：');
    rows.forEach(r => console.log('  ' + r.uid + ' | ' + (r.phone || '-') + ' | ' + (r.email || '-') +
      ' | 信 ' + r.letters_n + ' 领 ' + r.claims_n + ' | 码 ' + (r.codes || '-')));
    console.log('\n标题：' + title);
    console.log('正文：' + body);
    return;
  }

  let ok = 0, skip = 0, fail = 0;
  for (const r of rows) {
    const msg = {
      id: tag + '-' + batch + '-' + r.uid.slice(-6),
      kicker: 'A NOTE FOR YOU',
      title: title,
      body: body,
      button: '我知道了'
    };
    const key = 'user_messages:' + r.uid;
    const val = JSON.stringify([msg]).replace(/'/g, "''");
    try {
      /* 队列：已有消息就追加，没有就新建（同一批次不重复加） */
      const sql = `INSERT INTO da_config(key, value) VALUES ('${key}', '${val}')
        ON CONFLICT (key) DO UPDATE SET value = (
          CASE
            WHEN da_config.value::jsonb @> '[{"id":"${msg.id}"}]'::jsonb THEN da_config.value
            ELSE (da_config.value::jsonb || '${val}'::jsonb)::text
          END
        )
        RETURNING key`;
      const res = await ops(sql);
      if (res.length) { ok++; }
      else { fail++; }
    } catch (e) {
      console.error('  失败 ' + r.uid + ' → ' + (e.message || e));
      fail++;
    }
  }
  console.log('\n写入完成：成功 ' + ok + ' · 失败 ' + fail + ' · 跳过 ' + skip);
  console.log('提示：用户下次打开网站（约 1.5 秒后）就会看到提醒卡片。');
})().catch(e => { console.error('执行失败：', e.message || e); process.exit(1); });
