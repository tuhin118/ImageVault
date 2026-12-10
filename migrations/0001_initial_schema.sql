-- ImageVault Phase 2 Step 3.1: Initial Cloudflare D1 Schema
-- Compatible with SQLite / Cloudflare D1

CREATE TABLE IF NOT EXISTS albums (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
  share_token_hash TEXT UNIQUE CHECK (share_token_hash IS NULL OR length(trim(share_token_hash)) > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'revoked')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  published_at TEXT CHECK (published_at IS NULL OR published_at GLOB '????-??-??T??:??:??*Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at GLOB '????-??-??T??:??:??*Z'),
  CHECK (
    (status = 'draft' AND published_at IS NULL AND revoked_at IS NULL)
    OR (status = 'published' AND published_at IS NOT NULL AND revoked_at IS NULL AND share_token_hash IS NOT NULL)
    OR (status = 'revoked' AND revoked_at IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS album_images (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  r2_key TEXT NOT NULL UNIQUE CHECK (length(trim(r2_key)) > 0),
  original_filename TEXT NOT NULL CHECK (length(trim(original_filename)) > 0),
  content_type TEXT NOT NULL CHECK (
    content_type IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif')
  ),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  UNIQUE (album_id, position)
);

CREATE INDEX IF NOT EXISTS idx_albums_owner_created
  ON albums (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_albums_owner_status_updated
  ON albums (owner_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_albums_status
  ON albums (status);

CREATE INDEX IF NOT EXISTS idx_album_images_album_position_created
  ON album_images (album_id, position ASC, created_at ASC);
