-- ImageVault Phase 2 Step 3.4: Anonymous Album Capability, 3h Expiration, Cleanup & Rate Limits
-- Uses lossless D1-safe table rebuild (avoids ON DELETE CASCADE data loss on DROP TABLE albums)

PRAGMA defer_foreign_keys = ON;

CREATE TABLE albums_new (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  owner_id TEXT CHECK (owner_id IS NULL OR length(trim(owner_id)) > 0),
  upload_token_hash TEXT UNIQUE CHECK (upload_token_hash IS NULL OR length(trim(upload_token_hash)) > 0),
  upload_token_expires_at TEXT CHECK (upload_token_expires_at IS NULL OR upload_token_expires_at GLOB '????-??-??T??:??:??*Z'),
  share_token_hash TEXT UNIQUE CHECK (share_token_hash IS NULL OR length(trim(share_token_hash)) > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'revoked')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (created_at GLOB '????-??-??T??:??:??*Z'),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (updated_at GLOB '????-??-??T??:??:??*Z'),
  published_at TEXT CHECK (published_at IS NULL OR published_at GLOB '????-??-??T??:??:??*Z'),
  expires_at TEXT CHECK (expires_at IS NULL OR expires_at GLOB '????-??-??T??:??:??*Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at GLOB '????-??-??T??:??:??*Z'),
  cleanup_status TEXT NOT NULL DEFAULT 'pending' CHECK (cleanup_status IN ('pending', 'processing', 'failed')),
  cleanup_attempts INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_attempts >= 0),
  cleanup_lock_until TEXT CHECK (cleanup_lock_until IS NULL OR cleanup_lock_until GLOB '????-??-??T??:??:??*Z'),
  last_cleanup_error TEXT CHECK (last_cleanup_error IS NULL OR length(last_cleanup_error) <= 256),
  CHECK (
    (status = 'draft' AND published_at IS NULL AND expires_at IS NULL AND revoked_at IS NULL)
    OR (status = 'published' AND published_at IS NOT NULL AND expires_at IS NOT NULL AND revoked_at IS NULL AND share_token_hash IS NOT NULL)
    OR (status = 'revoked' AND revoked_at IS NOT NULL)
  )
);

INSERT INTO albums_new (
  id, owner_id, upload_token_hash, upload_token_expires_at, share_token_hash,
  status, created_at, updated_at, published_at, expires_at, revoked_at,
  cleanup_status, cleanup_attempts, cleanup_lock_until, last_cleanup_error
)
SELECT
  id,
  owner_id,
  NULL,
  NULL,
  share_token_hash,
  status,
  created_at,
  updated_at,
  published_at,
  CASE
    WHEN status = 'published' AND published_at IS NOT NULL
      THEN strftime('%Y-%m-%dT%H:%M:%fZ', datetime(published_at, '+3 hours'))
    ELSE NULL
  END,
  revoked_at,
  'pending',
  0,
  NULL,
  NULL
FROM albums;

CREATE TABLE album_images_backup (
  id TEXT PRIMARY KEY NOT NULL,
  album_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO album_images_backup (
  id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
)
SELECT id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
FROM album_images;

DROP TABLE album_images;
DROP TABLE albums;

ALTER TABLE albums_new RENAME TO albums;

CREATE TABLE album_images (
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

INSERT INTO album_images (
  id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
)
SELECT id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
FROM album_images_backup;

DROP TABLE album_images_backup;

CREATE INDEX IF NOT EXISTS idx_albums_owner_created
  ON albums (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_albums_owner_status_updated
  ON albums (owner_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_albums_status_expires
  ON albums (status, expires_at);

CREATE INDEX IF NOT EXISTS idx_albums_cleanup_queue
  ON albums (status, expires_at, cleanup_lock_until, cleanup_status);

CREATE INDEX IF NOT EXISTS idx_album_images_album_position_created
  ON album_images (album_id, position ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY NOT NULL CHECK (length(trim(bucket_key)) > 0),
  window_start INTEGER NOT NULL CHECK (window_start >= 0),
  request_count INTEGER NOT NULL CHECK (request_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window
  ON rate_limits (window_start);
