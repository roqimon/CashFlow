CREATE TABLE IF NOT EXISTS cashflow_accounts (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  password_hash text NOT NULL,
  email_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cashflow_accounts_email_lowercase CHECK (email = lower(email))
);
CREATE UNIQUE INDEX IF NOT EXISTS cashflow_accounts_email_uq ON cashflow_accounts (lower(email));

CREATE TABLE IF NOT EXISTS cashflow_sessions (
  token_hash char(64) PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS cashflow_sessions_account_idx ON cashflow_sessions (account_id, expires_at);

CREATE TABLE IF NOT EXISTS cashflow_auth_tokens (
  token_hash char(64) PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cashflow_auth_attempts (
  subject_hash char(64) NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cashflow_auth_attempts_time_idx ON cashflow_auth_attempts (attempted_at);
CREATE INDEX IF NOT EXISTS cashflow_auth_attempts_subject_time_idx ON cashflow_auth_attempts (subject_hash, attempted_at);

CREATE TABLE IF NOT EXISTS cashflow_transactions (
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  transaction_id text NOT NULL,
  payload jsonb,
  is_deleted boolean NOT NULL DEFAULT false,
  client_updated_at timestamptz,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, transaction_id)
);
CREATE INDEX IF NOT EXISTS cashflow_transactions_account_updated_idx ON cashflow_transactions (account_id, server_updated_at);

CREATE TABLE IF NOT EXISTS cashflow_documents (
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  document_key text NOT NULL,
  payload jsonb,
  is_deleted boolean NOT NULL DEFAULT false,
  client_updated_at timestamptz,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, document_key)
);

CREATE TABLE IF NOT EXISTS cashflow_receipts (
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  receipt_id text NOT NULL,
  mime_type text NOT NULL DEFAULT 'image/jpeg',
  file_path text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, receipt_id)
);
CREATE INDEX IF NOT EXISTS cashflow_receipts_account_idx ON cashflow_receipts (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cashflow_ai_runs (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  run_date date NOT NULL,
  trigger_type text NOT NULL CHECK (trigger_type IN ('nightly', 'manual')),
  checked_count int NOT NULL DEFAULT 0,
  updated_count int NOT NULL DEFAULT 0,
  changes jsonb NOT NULL DEFAULT '[]'::jsonb,
  token_usage jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cashflow_ai_runs_account_date_idx ON cashflow_ai_runs (account_id, run_date DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS cashflow_ai_usage (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  feature text NOT NULL DEFAULT 'other',
  provider text NOT NULL,
  model text NOT NULL,
  is_peak boolean NOT NULL DEFAULT false,
  prompt_tokens int NOT NULL DEFAULT 0,
  cache_hit_tokens int NOT NULL DEFAULT 0,
  cache_miss_tokens int NOT NULL DEFAULT 0,
  completion_tokens int NOT NULL DEFAULT 0,
  total_tokens int NOT NULL DEFAULT 0,
  cost_usd numeric(12, 8) NOT NULL DEFAULT 0,
  cost_idr numeric(12, 4) NOT NULL DEFAULT 0,
  latency_ms int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cashflow_ai_usage_account_time_idx ON cashflow_ai_usage (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cashflow_family_ledgers (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  invite_code text NOT NULL UNIQUE,
  owner_account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cashflow_family_members (
  ledger_id uuid NOT NULL REFERENCES cashflow_family_ledgers(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ledger_id, account_id)
);
CREATE INDEX IF NOT EXISTS cashflow_family_members_account_idx ON cashflow_family_members (account_id);

CREATE TABLE IF NOT EXISTS cashflow_family_transactions (
  ledger_id uuid NOT NULL REFERENCES cashflow_family_ledgers(id) ON DELETE CASCADE,
  transaction_id text NOT NULL,
  author_account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  author_email text NOT NULL,
  payload jsonb,
  is_deleted boolean NOT NULL DEFAULT false,
  client_updated_at timestamptz,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (ledger_id, transaction_id)
);
CREATE INDEX IF NOT EXISTS cashflow_family_transactions_updated_idx ON cashflow_family_transactions (ledger_id, server_updated_at);

CREATE TABLE IF NOT EXISTS cashflow_ingest_tokens (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES cashflow_accounts(id) ON DELETE CASCADE,
  token_hash char(64) NOT NULL UNIQUE,
  label text NOT NULL DEFAULT 'Bot / Webhook',
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS cashflow_ingest_tokens_account_idx ON cashflow_ingest_tokens (account_id, revoked_at);
