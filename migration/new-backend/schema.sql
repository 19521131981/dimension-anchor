-- DIMENSION ANCHOR · 独立登录/资产库 Schema (Neon / Supabase PostgreSQL)
-- 目标：不依赖 WorkBuddy 云运行时；手机号、编码、余额、发放记录永久保存在托管 PostgreSQL。
-- 执行：psql "$DATABASE_URL" -f schema.sql  （Neon 也可在 SQL Editor 粘贴执行）

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ── 身份 ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS da_users (
  id           text PRIMARY KEY,                 -- 稳定不变：迁移时取旧 auth.users.sub / id
  phone        text UNIQUE,
  email        text UNIQUE,
  status       text NOT NULL DEFAULT 'active',
  legacy_id    text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_login   timestamptz,
  -- 只有可登录用户必须有手机号或邮箱；匿名/系统占位账号允许为空
  CONSTRAINT da_users_identifier CHECK (phone IS NOT NULL OR email IS NOT NULL OR status <> 'active')
);
CREATE INDEX IF NOT EXISTS da_users_phone_idx ON da_users(phone);
CREATE INDEX IF NOT EXISTS da_users_email_idx ON da_users(email);

CREATE TABLE IF NOT EXISTS da_otp (
  challenge_id text PRIMARY KEY,
  channel      text NOT NULL CHECK (channel IN ('phone','email')),
  target       text NOT NULL,
  code_hash    text NOT NULL,
  expires_at   timestamptz NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,
  consumed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS da_otp_target_idx ON da_otp(channel, target, created_at DESC);

-- ── 用户编码与资产 ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS da_user_codes (
  owner_id   text PRIMARY KEY REFERENCES da_users(id) ON DELETE CASCADE,
  code       text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS da_quota (
  owner_id   text PRIMARY KEY REFERENCES da_users(id) ON DELETE CASCADE,
  free_left  integer NOT NULL DEFAULT 1,
  paid_left  integer NOT NULL DEFAULT 0,
  chat_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS da_code_grants (
  id         bigserial PRIMARY KEY,
  code       text NOT NULL,
  uses       integer NOT NULL DEFAULT 0,
  amount     numeric(10,2),
  note       text,
  batch      text,
  granted_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS da_code_grants_code_idx ON da_code_grants(code);

CREATE TABLE IF NOT EXISTS da_code_grant_claims (
  grant_id   bigint NOT NULL REFERENCES da_code_grants(id) ON DELETE CASCADE,
  owner_id   text NOT NULL REFERENCES da_users(id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (grant_id, owner_id)
);
CREATE INDEX IF NOT EXISTS da_code_grant_claims_owner_idx ON da_code_grant_claims(owner_id);

-- 旧版占卜码（da_codes / da_redemptions）保留，兼容仍在使用的兑换入口
CREATE TABLE IF NOT EXISTS da_codes (
  id          bigserial PRIMARY KEY,
  code_hash   text NOT NULL UNIQUE,
  batch_id    text,
  label       text,
  hint        text,
  expires_at  timestamptz,
  max_uses    integer NOT NULL DEFAULT 1,
  used_count  integer NOT NULL DEFAULT 0,
  grant_days  integer,
  disabled    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS da_redemptions (
  id         bigserial PRIMARY KEY,
  owner_id   text NOT NULL REFERENCES da_users(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, code_hash)
);

CREATE TABLE IF NOT EXISTS da_entitlements (
  id         bigserial PRIMARY KEY,
  owner_id   text NOT NULL REFERENCES da_users(id) ON DELETE CASCADE,
  kind       text NOT NULL,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS da_entitlements_owner_idx ON da_entitlements(owner_id);

-- ── 配置 / 内容 / 日志 ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS da_config (
  key        text PRIMARY KEY,
  value      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS letters (
  id          text PRIMARY KEY,
  lid         text,
  user_id     text,
  device_id   text,
  direction   text,
  status      text,
  title       text,
  greeting    text,
  body        text,
  signature   text,
  mood        text,
  letter_type text,
  char_id     text,
  char_name   text,
  relation_cn text,
  theme_key   text,
  faved       boolean NOT NULL DEFAULT false,
  source      text,
  model       text,
  reply_to    text,
  date_key    text,
  payload     jsonb,
  cards       jsonb,
  at          bigint,
  updated_at  bigint,
  sent_at     bigint
);
CREATE UNIQUE INDEX IF NOT EXISTS letters_lid_idx ON letters(lid) WHERE lid IS NOT NULL;
CREATE INDEX IF NOT EXISTS letters_user_idx ON letters(user_id);
CREATE INDEX IF NOT EXISTS letters_device_idx ON letters(device_id);
CREATE INDEX IF NOT EXISTS letters_updated_idx ON letters(updated_at DESC);

CREATE TABLE IF NOT EXISTS da_backups (
  id         bigserial PRIMARY KEY,
  owner_id   text,
  kind       text,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS da_ask_log (
  id         bigserial PRIMARY KEY,
  owner_id   text,
  ticket     text,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS da_err (
  id         bigserial PRIMARY KEY,
  owner_id   text,
  message    text,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS da_visit (
  id         bigserial PRIMARY KEY,
  owner_id   text,
  device_id  text,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS da_admins (
  id         text PRIMARY KEY,          -- 与 da_users.id 对应
  role       text NOT NULL DEFAULT 'admin',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ── Webhook 幂等与审计 ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS da_webhook_events (
  event_id   text PRIMARY KEY,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS da_audit_logs (
  id         bigserial PRIMARY KEY,
  level      text NOT NULL DEFAULT 'info',
  event      text NOT NULL,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS da_audit_logs_event_idx ON da_audit_logs(event, created_at DESC);

-- 默认配置（导入文件会覆盖）
INSERT INTO da_config(key, value) VALUES
  ('pay_qr', '/assets/media/pay-qr.webp'),
  ('pay_wechat', 'yefei_liang')
ON CONFLICT (key) DO NOTHING;
