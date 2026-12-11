-- ImageVault: Server-Side 100 MB Hourly Usage Accounting & Admin Sessions
-- Non-destructive additive migration (preserves all existing D1 tables and data)

CREATE TABLE IF NOT EXISTS upload_usage_events (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  actor_hash TEXT NOT NULL CHECK (length(trim(actor_hash)) > 0),
  album_id TEXT NOT NULL,
  image_id TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (created_at GLOB '????-??-??T??:??:??*Z')
);

CREATE INDEX IF NOT EXISTS idx_upload_usage_actor_created
  ON upload_usage_events (actor_hash, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_upload_usage_created
  ON upload_usage_events (created_at);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  session_token_hash TEXT NOT NULL UNIQUE CHECK (length(trim(session_token_hash)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  expires_at TEXT NOT NULL CHECK (expires_at GLOB '????-??-??T??:??:??*Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at GLOB '????-??-??T??:??:??*Z')
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires
  ON admin_sessions (expires_at);
