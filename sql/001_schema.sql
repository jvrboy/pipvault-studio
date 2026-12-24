-- PipVault Studio — personal forex bot repository & testing lab
-- Idempotent schema. All tables use the shared-database prefix pipv_.
-- RLS enabled with NO policies: anon is locked out; the serverless function
-- connects as the DB owner (bypasses RLS) and enforces device scoping itself.

CREATE TABLE IF NOT EXISTS pipv_bots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id text NOT NULL,
  name text NOT NULL,
  version text NOT NULL DEFAULT 'v1.0.0',
  platform text NOT NULL DEFAULT 'Other',
  strategy text NOT NULL DEFAULT 'Trend',
  pairs text[] NOT NULL DEFAULT '{EUR/USD}',
  timeframe text NOT NULL DEFAULT 'M15',
  status text NOT NULL DEFAULT 'Testing',
  risk text NOT NULL DEFAULT 'Medium',
  starred boolean NOT NULL DEFAULT false,
  tags text[] NOT NULL DEFAULT '{}',
  notes text NOT NULL DEFAULT '',
  filename text NOT NULL,
  size integer NOT NULL DEFAULT 0,
  mime text NOT NULL DEFAULT 'text/plain',
  is_binary boolean NOT NULL DEFAULT false,
  hash text NOT NULL DEFAULT '',
  content text NOT NULL DEFAULT '',
  metrics jsonb NOT NULL DEFAULT '{"winRate":0,"profitFactor":0,"maxDrawdown":0,"netReturn":0,"trades":0}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE pipv_bots ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS pipv_bots_device_idx ON pipv_bots (device_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS pipv_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_id uuid NOT NULL REFERENCES pipv_bots(id) ON DELETE CASCADE,
  version text NOT NULL,
  filename text NOT NULL,
  size integer NOT NULL DEFAULT 0,
  notes text NOT NULL DEFAULT '',
  is_binary boolean NOT NULL DEFAULT false,
  mime text NOT NULL DEFAULT 'text/plain',
  content text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE pipv_versions ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS pipv_versions_bot_idx ON pipv_versions (bot_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pipv_backtests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id text NOT NULL,
  bot_id uuid REFERENCES pipv_bots(id) ON DELETE SET NULL,
  bot_name text NOT NULL DEFAULT 'Custom',
  pair text NOT NULL DEFAULT 'EUR/USD',
  timeframe text NOT NULL DEFAULT 'M15',
  source text NOT NULL DEFAULT 'Simulated',
  start_balance numeric NOT NULL DEFAULT 10000,
  params jsonb NOT NULL DEFAULT '{}',
  metrics jsonb NOT NULL DEFAULT '{}',
  equity jsonb NOT NULL DEFAULT '[]',
  drawdowns jsonb NOT NULL DEFAULT '[]',
  trades jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE pipv_backtests ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS pipv_backtests_device_idx ON pipv_backtests (device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pipv_backtests_bot_idx ON pipv_backtests (bot_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pipv_presets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id text NOT NULL,
  name text NOT NULL,
  bot_id uuid REFERENCES pipv_bots(id) ON DELETE SET NULL,
  bot_name text NOT NULL DEFAULT 'General',
  content text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE pipv_presets ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS pipv_presets_device_idx ON pipv_presets (device_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pipv_activity (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id text NOT NULL,
  icon text NOT NULL DEFAULT 'activity',
  text text NOT NULL,
  tag text NOT NULL DEFAULT 'Vault',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE pipv_activity ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS pipv_activity_device_idx ON pipv_activity (device_id, id DESC);
