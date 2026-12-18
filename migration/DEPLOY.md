# DIMENSION ANCHOR · 登录与用户数据独立迁移交付清单

生成时间：2026-12-16  
状态：**代码与脚本已就绪，尚未正式切流**。原因：原实例暂停期间无法导出存量数据，且新库/短信凭证未提供。

---

## 1. 当前结果

已完成：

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
| `DATABASE_URL` | 是 | Neon PostgreSQL 连接串 |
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
