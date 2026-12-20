# DIMENSION ANCHOR · 登录与用户数据独立迁移交付清单

生成时间：2026-12-16  
状态：**代码与脚本已就绪，尚未正式切流**。原因：原实例暂停期间无法导出存量数据，且新库/短信凭证未提供。

---

## 1. 当前结果（2026-12-18 更新）

已完成：
- **原实例已于 2026-12-18 13:32 自动解冻**，全量数据已导出落盘（见 `migration/数据核对报告.md`）
- **v2 后端已部署上线并通过线上验证**：`/api/da-v2?r=llm.models` 200、`health` 正确提示缺 `DATABASE_URL`、`data.rpc` 无 token 401、`/api/pay-webhook` 无签名 401、`/api/cron-backup` 无密钥 403；旧接口与首页无回归
- 后端为 **CommonJS + Vercel Node 运行时 (req,res)**；共享库在 `lib/da-lib.js`（不放 `api/`，避免被当成函数入口导致构建失败）

- 新后端：`api/da-lib.js`、`api/da-v2.js`、`api/pay-webhook.js`、`api/cron-backup.js`
- 新前端客户端：`site/assets/js/da-cloud-v2.js`（26 个页面已替换旧 SDK 引用，根目录/site 双副本已同步）
- 登录地址：`site/assets/js/da-cloud-config.js` 改为同源 `/api/da-v2`
- `da-auth.js` 改为优先使用新客户端，交互流程未改
- 数据库 Schema：`migration/new-backend/schema.sql`
- 数据导入器：`migration/new-backend/import-legacy.mjs`
- 迁移后逐用户核对：`migration/tests/verify-migration.mjs`
- 单元测试：`npm test` → 7/7 通过
- 每日备份 + 日志审计 + `ops.status` 异常查看接口

未完成（需要你提供）：

1. 原实例导出的 CSV（放入 `migration/legacy-export/`）
2. Neon 数据库连接串 `DATABASE_URL`
3. 短信服务凭证（腾讯云 SMS）与邮件服务凭证（Resend）
4. Webhook 签名密钥、运维令牌、备份投递地址（可选但建议）

---

## 2. 数据库准备（Neon）

在 Neon 新建 PostgreSQL 数据库，执行：

```bash
psql "$DATABASE_URL" -f migration/new-backend/schema.sql
```

> 当前 SQL 层通过 Neon 的 HTTPS `/sql` 接口访问，无需安装任何 npm 依赖。  
> Supabase 本身没有等价的 HTTP SQL 端点；如坚持 Supabase，需要额外引入 `postgres`/`pg` 依赖改造 `api/da-lib.js` 的 `sql()`，或改用 Neon。推荐 Neon。

---

## 3. 存量数据导出

原 WorkBuddy 应用 `wbapp_gwulqLjj4p42vvyAlU0zBS` 已暂停，接口返回 `DATABASE_RESOURCE_ISOLATED / 402`，后台 SQL 工具返回 `ACCESS_TOKEN_INVALID`。官方文档说明暂停期间**不能访问或导出**，数据按会员等级保留 30/60 天。

需要你在云服务管理页恢复后（或从已有备份）导出并放到：

```
migration/legacy-export/
```

最少文件：

| 文件 | 作用 |
|---|---|
| `auth_users.csv` | 手机号、稳定 id/sub |
| `da_user_codes.csv` | 用户编码 |
| `da_quota.csv` | 免费/付费余额 |
| `da_code_grants.csv` | 充值/发放记录（订单） |
| `da_code_grant_claims.csv` | 已领取记录 |
| `da_config.csv` | 收款码、微信号、个人留言 |
| `letters.csv` | 信件 |

字段名支持常见的 `sub/id/owner_id/user_id`、`phone_number/phone`、`code/user_code`、`free_left/free`、`paid_left/paid` 等别名。

---

## 4. 导入与校验

```bash
# 只生成 SQL 和报告，不写库
DATABASE_URL='postgresql://...' node migration/new-backend/import-legacy.mjs

# 确认 migration-report.json 的 one_to_one.ok === true，issues 为空
# 正式写入
DATABASE_URL='postgresql://...' node migration/new-backend/import-legacy.mjs --apply

# 逐用户核对手机号、编码、余额、待领取次数
DATABASE_URL='postgresql://...' node migration/tests/verify-migration.mjs
```

---

## 5. Vercel 环境变量

在 Vercel Project → Settings → Environment Variables 配置：

| 变量 | 必填 | 说明 |
|---|---|---|
| `DATABASE_URL` | 是 | Neon PostgreSQL 连接串（**当前唯一硬阻塞**） |
| `JWT_SECRET` | 是 | JWT HS256 签名密钥，至少 32 位随机串 |
| `OTP_SECRET` | 否 | 验证码哈希盐，默认复用 JWT_SECRET |
| `TENCENT_SMS_SECRET_ID` | 是 | 腾讯云 SMS SecretId |
| `TENCENT_SMS_SECRET_KEY` | 是 | 腾讯云 SMS SecretKey |
| `TENCENT_SMS_SDK_APP_ID` | 是 | 腾讯云 SMS SDKAppID |
| `TENCENT_SMS_TEMPLATE_ID` | 是 | 验证码模板 ID |
| `TENCENT_SMS_SIGN_NAME` | 否 | 签名，默认「维度锚点」 |
| `TENCENT_SMS_REGION` | 否 | 默认 `ap-guangzhou` |
| `RESEND_API_KEY` | 否 | 邮箱验证码（Resend） |
| `EMAIL_FROM` | 否 | 发件邮箱 |
| `DEEPSEEK_API_KEY` | 是 | 解读/传讯模型 |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-chat` |
| `WEBHOOK_SECRET` | 是 | 支付回调 HMAC-SHA256 密钥 |
| `ADMIN_SECRET` | 否 | 管理员认领密钥 |
| `ADMIN_UIDS` | 否 | 管理员 uid 列表，逗号分隔 |
| `OPS_TOKEN` | 否 | `/api/da-v2?r=ops.status` 访问令牌 |
| `CRON_SECRET` | 否 | Vercel Cron 调用备份接口的 Bearer token |
| `BACKUP_WEBHOOK_URL` | 否 | 每日备份投递地址 |
| `PAY_WECHAT` | 否 | 兜底微信号 |
| `SMS_PROVIDER` / `EMAIL_PROVIDER` | 否 | 测试时设 `mock` |
| `ALLOW_MOCK_OTP` | 否 | 仅测试环境设 `true`，会返回 `dev_code` |

**绝不能把 `ALLOW_MOCK_OTP=true` 放到生产环境。**

---

## 6. 部署

```bash
cd /Users/Admin/WorkBuddy/2026-11-01-12-04-23
git status --short
git add -A
git commit -m "migration: independent auth and user data on vercel"
git push github main
```

Vercel 从 `github` remote 自动部署，约 30 秒生效。

部署后验证：

```bash
curl https://www.dimanchor.xyz/api/da-v2?r=health
```

预期：`{"ok":true,"service":"da-v2",...}`

---

## 7. Webhook

回调地址：

```
https://www.dimanchor.xyz/api/pay-webhook
```

签名：

```
x-webhook-signature: sha256=<HMAC_SHA256(rawBody, WEBHOOK_SECRET)>
```

请求体示例：

```json
{
  "event_id": "PAY-20261216-0001",
  "phone": "13892061790",
  "uses": 39,
  "amount": 25.9
}
```

也支持 `code` / `user_code` 代替手机号。同一 `event_id` 重复回调只入账一次；每次到账写 `da_audit_logs`。

---

## 8. 测试

```bash
# 单元测试（无需数据库）
npm test

# 全链路（需要 DATABASE_URL；mock 短信；自动清理测试数据）
DATABASE_URL='postgresql://...' npm run test:e2e

# 老用户迁移核对（需要导出的 CSV 和新库）
DATABASE_URL='postgresql://...' node migration/tests/verify-migration.mjs
```

E2E 覆盖：健康检查 → 发码 → 登录拿 JWT → 查编码 → 查资产 → Webhook 到账 → 重复回调幂等 → 清理。

---

## 9. 切换与回滚

### 切换前置条件

- 数据导入完成，`verify-migration.mjs` 全部通过
- Vercel 环境变量配置完成
- 生产环境 `SMS_PROVIDER` 不是 mock，`ALLOW_MOCK_OTP` 未设置
- 健康检查正常

### 切换

1. 部署代码（此时前端已指向 `/api/da-v2`）
2. 在 WorkBuddy 支付后台把回调地址改为 `https://www.dimanchor.xyz/api/pay-webhook`
3. 用一个真实老手机号登录，核对编码和余额
4. 用一笔小额支付验证回调到账

### 回滚

代码回滚到上一 commit：

```bash
git revert <migration-commit>
git push github main
```

数据不动：新库里的用户、编码、余额、发放记录都保留，下次可继续切换。  
支付回调地址改回 WorkBuddy 原地址即可。

---

## 10. 已知约束

- 暂停实例的数据只能由你在保留期内恢复/导出，我无法绕过官方限制。
- 本后端先支持 Neon；Supabase 需要改造 SQL 层。
- 短信和邮件必须配置真实服务商凭证，否则验证码发不出去（mock 仅测试）。
- 老用户的「用户编码」以 `da_user_codes.code` 为准；导入器会严格校验一对一关系。
- 原 WorkBuddy 实例只保留支付下单页面，不再参与登录或用户数据读取。


---

## 11. 2026-12-18 补充说明

### 已上线的 v2 接口（需填环境变量后可用）
| 路由 | 方法 | 说明 |
|---|---|---|
| `/api/da-v2?r=health` | GET | 探活 |
| `/api/da-v2?r=auth.send` | POST | 发验证码（腾讯云 SMS） |
| `/api/da-v2?r=auth.verify` | POST | 校验并签发 JWT |
| `/api/da-v2?r=auth.me` | GET | 查询用户与资产 |
| `/api/da-v2?r=data.rpc` | POST | 业务接口（da_my_code / da_my_grants / da_claim_grant / da_q_get …） |
| `/api/da-v2?r=data.table` | POST | 信件等表读写 |
| `/api/da-v2?r=llm.models` / `llm.chat` | GET/POST | 模型直连 DeepSeek |
| `/api/pay-webhook` | POST | 支付回调入账（HMAC 签名） |
| `/api/cron-backup` | GET | 每日备份（Bearer `CRON_SECRET`） |
| `/api/da-v2?r=ops.status&token=…` | GET | 运维状态（需 `OPS_TOKEN`） |

### 环境变量模板
已生成到 `migration/vercel-env.txt`（含随机密钥，已 gitignore）。
填入 Vercel 后依次执行：建表 → `node migration/new-backend/import-legacy.mjs --apply` → `node migration/tests/verify-migration.mjs` → `npm run test:e2e` → 核对报告确认 → 切前端与 Webhook。

### 运行时踩坑（已修，勿回退）
1. Vercel Node 运行时是 `(req, res)`，**不是** Web `Request/Response`；返回 `Response` 对象会导致响应一直悬挂（连接不结束）。
2. `api/` 目录下的每个文件都会被当成函数入口，共享库必须放 `lib/`，否则构建失败。
3. `package.json` **不能带** `"type": "module"`，否则仓库里所有 CommonJS 函数（api/relay.js 等）会一起崩。
4. 分享库里的 `json()/bad()` 只返回 `{status, body}`，由调用方 `res.status().json()` 输出，保持运行时无关。

---

## 12. 2026-12-19 增补：上云备份 / 90 天会话 / 绑定邮箱 / 人工登录码

### 新增能力
| 能力 | 说明 |
|---|---|
| 本机数据上云 | 新增 `da_threads`（传讯线程）、`da_readings`（解读）、`da_profiles`（角色档案）、`da_user_devices`（用户↔设备）。前端 `da-sync.js` 登录后自动上传，并把云端数据合并回本机——档案室与传讯页**无需改读取逻辑**即可看到云端那份 |
| 本机上限放开 | threads 60→400、readings 200→1200、profiles 40→200、letters 300→800 |
| 会话 90 天 | access 1 小时且前端 401 自动静默续期；refresh 90 天（`SESSION_ACCESS_TTL` / `SESSION_REFRESH_TTL` 可配） |
| 绑定邮箱 | `POST /api/da-v2?r=account.bind-email`，**登录态直接绑定，不需要短信**；用户中心已加「登录邮箱」区块 |
| 资料上云 | `POST /api/da-v2?r=account.profile`，昵称与头像存账号行，换设备保留 |

### 运维工具（都走运维令牌，不进前端）
```bash
# 每日充值发放（写新库，约 2 秒）
node migration/ops/grant.mjs --file bills.txt
node migration/ops/grant.mjs --dry "DA-GWC2CM 9次"

# 人工一次性登录码（不需要任何短信服务商）
node migration/ops/make-code.mjs --phone 13892061790
node migration/ops/make-code.mjs --email a@b.com --code 123456 --ttl 30
```

### 验收结果
- 新功能验收 14/14：上云写入、覆盖不新增、读回、跨账号隔离、设备登记、绑定邮箱、邮箱占用冲突、资料保存、会话刷新与再刷新
- 原有全链路 E2E 12/12：登录换 JWT → 查编码 → 读余额 → 支付回调入账 → 幂等拦截 → 错误签名拒绝
- 单元测试 7/7

### 修复记录（勿回退）
`tableQuery` 的 insert 分支曾复用 `where()` 的参数，导致占位符整体错位（`$1` 无对应列 → PostgreSQL 42P18 类型无法推断），所有上云插入均失败。现 insert 不再携带 where 参数。
