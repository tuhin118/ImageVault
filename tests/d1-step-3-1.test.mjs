import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  assertD1Binding,
  createAlbum,
  getAlbumById,
  getAlbumByShareTokenHash,
  listAlbumsByOwner,
  updateAlbumStatus,
  deleteAlbumById,
  addAlbumImage,
  listAlbumImages,
  getAlbumWithImages,
  deleteAlbumImageById
} from '../functions/api/_lib/database.js';
import { inspectEnvironment } from '../functions/api/_lib/env.js';
import { ApiError } from '../functions/api/_lib/errors.js';

function createMockD1() {
  const albums = new Map();
  const images = new Map();
  const recordedQueries = [];

  function runStatement(sql, params) {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    recordedQueries.push({ sql: normalized, params: [...params] });

    if (normalized.startsWith('INSERT INTO albums')) {
      const [id, ownerId, shareTokenHash, status, createdAt, updatedAt, publishedAt, revokedAt] = params;
      if (albums.has(id)) {
        throw new Error('UNIQUE constraint failed: albums.id');
      }
      if (shareTokenHash !== null) {
        for (const existing of albums.values()) {
          if (existing.share_token_hash === shareTokenHash) {
            throw new Error('UNIQUE constraint failed: albums.share_token_hash');
          }
        }
      }
      const row = {
        id,
        owner_id: ownerId,
        share_token_hash: shareTokenHash,
        status,
        created_at: createdAt,
        updated_at: updatedAt,
        published_at: publishedAt,
        revoked_at: revokedAt
      };
      albums.set(id, row);
      return { results: [row], meta: { changes: 1 } };
    }

    if (normalized.startsWith('SELECT id, owner_id, share_token_hash, status') && normalized.includes('WHERE id = ?')) {
      const row = albums.get(params[0]) || null;
      return { results: row ? [row] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith('SELECT id, owner_id, share_token_hash, status') && normalized.includes('WHERE share_token_hash = ?')) {
      const requirePublished = normalized.includes("status = 'published'") && normalized.includes('revoked_at IS NULL');
      const match = [...albums.values()].find((a) =>
        a.share_token_hash === params[0]
        && (!requirePublished || (a.status === 'published' && a.revoked_at === null))
      ) || null;
      return { results: match ? [match] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith('SELECT id, owner_id, share_token_hash, status') && normalized.includes('WHERE owner_id = ? AND status = ?')) {
      const [ownerId, status, limit, offset] = params;
      const rows = [...albums.values()]
        .filter((a) => a.owner_id === ownerId && a.status === status)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(offset, offset + limit);
      return { results: rows, meta: { changes: 0 } };
    }

    if (normalized.startsWith('SELECT id, owner_id, share_token_hash, status') && normalized.includes('WHERE owner_id = ?')) {
      const [ownerId, limit, offset] = params;
      const rows = [...albums.values()]
        .filter((a) => a.owner_id === ownerId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(offset, offset + limit);
      return { results: rows, meta: { changes: 0 } };
    }

    if (normalized.startsWith('UPDATE albums')) {
      const status = params[0];
      const albumId = params[params.length - 2];
      const ownerId = params[params.length - 1];
      const existing = albums.get(albumId);
      if (!existing || existing.owner_id !== ownerId) {
        return { results: [], meta: { changes: 0 } };
      }

      if (status === 'published') {
        const [, shareTokenHash, updatedAt, publishedAt] = params;
        for (const other of albums.values()) {
          if (other.id !== albumId && other.share_token_hash === shareTokenHash) {
            throw new Error('UNIQUE constraint failed: albums.share_token_hash');
          }
        }
        existing.status = 'published';
        existing.share_token_hash = shareTokenHash;
        existing.updated_at = updatedAt;
        existing.published_at = publishedAt;
        existing.revoked_at = null;
      } else if (status === 'revoked') {
        const [, updatedAt, revokedAt] = params;
        existing.status = 'revoked';
        if (normalized.includes('share_token_hash = NULL')) {
          existing.share_token_hash = null;
        }
        existing.updated_at = updatedAt;
        existing.revoked_at = revokedAt;
      } else {
        const [, shareTokenHash, updatedAt] = params;
        existing.status = 'draft';
        existing.share_token_hash = shareTokenHash;
        existing.updated_at = updatedAt;
        existing.published_at = null;
        existing.revoked_at = null;
      }
      return { results: [existing], meta: { changes: 1 } };
    }

    if (normalized.startsWith('DELETE FROM albums')) {
      const [albumId, ownerId] = params;
      const existing = albums.get(albumId);
      if (!existing || existing.owner_id !== ownerId) {
        return { results: [], meta: { changes: 0 } };
      }
      albums.delete(albumId);
      for (const [imgId, img] of images.entries()) {
        if (img.album_id === albumId) images.delete(imgId);
      }
      return { results: [], meta: { changes: 1 } };
    }

    if (normalized.startsWith('INSERT INTO album_images')) {
      let id;
      let albumId;
      let position;
      let r2Key;
      let originalFilename;
      let contentType;
      let sizeBytes;
      let createdAt;

      if (normalized.includes('COALESCE((SELECT MAX(position) + 1')) {
        [id, albumId, , r2Key, originalFilename, contentType, sizeBytes, createdAt] = params;
        const existingPos = [...images.values()]
          .filter((img) => img.album_id === albumId)
          .map((img) => img.position);
        position = existingPos.length > 0 ? Math.max(...existingPos) + 1 : 0;
      } else {
        [id, albumId, position, r2Key, originalFilename, contentType, sizeBytes, createdAt] = params;
      }

      if (!albums.has(albumId)) {
        throw new Error('FOREIGN KEY constraint failed');
      }
      if (images.has(id)) {
        throw new Error('UNIQUE constraint failed: album_images.id');
      }
      for (const img of images.values()) {
        if (img.r2_key === r2Key) {
          throw new Error('UNIQUE constraint failed: album_images.r2_key');
        }
        if (img.album_id === albumId && img.position === position) {
          throw new Error('UNIQUE constraint failed: album_images.album_id, album_images.position');
        }
      }

      const row = {
        id,
        album_id: albumId,
        position,
        r2_key: r2Key,
        original_filename: originalFilename,
        content_type: contentType,
        size_bytes: sizeBytes,
        created_at: createdAt
      };
      images.set(id, row);
      return { results: [row], meta: { changes: 1 } };
    }

    if (normalized.startsWith('SELECT id, album_id, position, r2_key')) {
      const [albumId] = params;
      const rows = [...images.values()]
        .filter((img) => img.album_id === albumId)
        .sort((a, b) => (a.position - b.position) || a.created_at.localeCompare(b.created_at));
      return { results: rows, meta: { changes: 0 } };
    }

    if (normalized.startsWith('DELETE FROM album_images')) {
      const [imageId, albumId] = params;
      const existing = images.get(imageId);
      if (!existing || existing.album_id !== albumId) {
        return { results: [], meta: { changes: 0 } };
      }
      images.delete(imageId);
      return { results: [], meta: { changes: 1 } };
    }

    throw new Error(`Unsupported mock SQL: ${normalized}`);
  }

  return {
    albums,
    recordedQueries,
    prepare(sql) {
      let boundParams = [];
      const stmt = {
        sql,
        bind(...args) {
          boundParams = args;
          return stmt;
        },
        async first() {
          const res = runStatement(sql, boundParams);
          return res.results[0] || null;
        },
        async all() {
          return runStatement(sql, boundParams);
        },
        async run() {
          const res = runStatement(sql, boundParams);
          return { success: true, meta: res.meta };
        },
        _exec() {
          return runStatement(sql, boundParams);
        }
      };
      return stmt;
    },
    async batch(statements) {
      return statements.map((stmt) => stmt._exec());
    }
  };
}

test('Missing or invalid VAULT_DB binding throws safe 503 DATABASE_UNAVAILABLE', async () => {
  for (const badEnv of [undefined, null, {}, { VAULT_DB: null }, { VAULT_DB: {} }]) {
    assert.throws(
      () => assertD1Binding(badEnv),
      (err) => err instanceof ApiError && err.status === 503 && err.code === 'DATABASE_UNAVAILABLE'
    );
  }

  await assert.rejects(
    () => getAlbumById({}, 'alb_1'),
    (err) => err instanceof ApiError && err.status === 503 && err.code === 'DATABASE_UNAVAILABLE'
  );
});

test('Valid VAULT_DB binding is detected safely by assertD1Binding and inspectEnvironment', () => {
  const mockDb = createMockD1();
  const env = { VAULT_DB: mockDb };

  assert.equal(assertD1Binding(env), mockDb);
  const envStatus = inspectEnvironment(env);
  assert.equal(envStatus.bindings.d1Database, true);
  assert.equal(envStatus.bindings.r2Bucket, false);
});

test('Prepared statements bind untrusted strings safely without SQL interpolation', async () => {
  const mockDb = createMockD1();
  const env = { VAULT_DB: mockDb };
  const sqliPayload = "alb_1'; DROP TABLE albums; --";

  const created = await createAlbum(env, {
    id: sqliPayload,
    ownerId: "owner_1' OR '1'='1",
    now: '2026-12-10T05:00:00.000Z'
  });

  assert.equal(created.id, sqliPayload);
  const lastQuery = mockDb.recordedQueries[0];
  assert.equal(lastQuery.sql.includes('DROP TABLE'), false);
  assert.equal(lastQuery.sql.includes('VALUES (?, ?, ?, ?, ?, ?, ?, ?)'), true);
  assert.equal(lastQuery.params[0], sqliPayload);
});

test('Album revocation invalidates share_token_hash and blocks lookup with old token (mock D1)', async () => {
  const mockDb = createMockD1();
  const env = { VAULT_DB: mockDb };

  await createAlbum(env, {
    id: 'alb_revoke_1',
    ownerId: 'owner_a',
    status: 'published',
    shareTokenHash: 'sha256_old_token_1',
    now: '2026-12-10T05:00:00.000Z'
  });

  // Active album lookup works prior to revocation
  const beforeRevoke = await getAlbumByShareTokenHash(env, 'sha256_old_token_1');
  assert.equal(beforeRevoke.id, 'alb_revoke_1');
  assert.equal(beforeRevoke.status, 'published');

  // Revoke album
  const revoked = await updateAlbumStatus(env, {
    albumId: 'alb_revoke_1',
    ownerId: 'owner_a',
    status: 'revoked',
    now: '2026-12-10T05:10:00.000Z'
  });
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.shareTokenHash, null);
  assert.equal(revoked.revokedAt, '2026-12-10T05:10:00.000Z');

  // Persisted album record no longer holds share_token_hash
  const stored = await getAlbumById(env, 'alb_revoke_1');
  assert.equal(stored.shareTokenHash, null);

  // Old share token lookup fails after revocation
  const afterRevokeLookup = await getAlbumByShareTokenHash(env, 'sha256_old_token_1');
  assert.equal(afterRevokeLookup, null);

  // Defense-in-depth: even if a legacy revoked row still carried a hash, lookup rejects non-published rows
  mockDb.albums.get('alb_revoke_1').share_token_hash = 'sha256_legacy_stale_token';
  const legacyRevokedLookup = await getAlbumByShareTokenHash(env, 'sha256_legacy_stale_token');
  assert.equal(legacyRevokedLookup, null);
});

test('Revoking one album keeps other active albums, tokens, and images intact (mock D1)', async () => {
  const mockDb = createMockD1();
  const env = { VAULT_DB: mockDb };

  await createAlbum(env, {
    id: 'alb_target',
    ownerId: 'owner_a',
    status: 'published',
    shareTokenHash: 'sha256_target_token',
    now: '2026-12-10T05:00:00.000Z'
  });
  await createAlbum(env, {
    id: 'alb_active_other',
    ownerId: 'owner_a',
    status: 'published',
    shareTokenHash: 'sha256_other_active_token',
    now: '2026-12-10T05:01:00.000Z'
  });

  await addAlbumImage(env, {
    id: 'img_target_1',
    albumId: 'alb_target',
    position: 0,
    r2Key: 'albums/alb_target/img_1.jpg',
    originalFilename: 'target.jpg',
    contentType: 'image/jpeg',
    sizeBytes: 1024,
    now: '2026-12-10T05:02:00.000Z'
  });
  await addAlbumImage(env, {
    id: 'img_other_1',
    albumId: 'alb_active_other',
    position: 0,
    r2Key: 'albums/alb_active_other/img_1.png',
    originalFilename: 'other.png',
    contentType: 'image/png',
    sizeBytes: 2048,
    now: '2026-12-10T05:03:00.000Z'
  });

  await updateAlbumStatus(env, {
    albumId: 'alb_target',
    ownerId: 'owner_a',
    status: 'revoked',
    now: '2026-12-10T05:05:00.000Z'
  });

  // Target album token invalidated
  assert.equal(await getAlbumByShareTokenHash(env, 'sha256_target_token'), null);

  // Other active album and its token & images remain completely untouched
  const otherLookup = await getAlbumByShareTokenHash(env, 'sha256_other_active_token');
  assert.equal(otherLookup.id, 'alb_active_other');
  assert.equal(otherLookup.status, 'published');
  assert.equal(otherLookup.shareTokenHash, 'sha256_other_active_token');
  assert.equal(otherLookup.revokedAt, null);

  const otherImages = await listAlbumImages(env, 'alb_active_other');
  assert.equal(otherImages.length, 1);
  assert.equal(otherImages[0].id, 'img_other_1');

  const targetImages = await listAlbumImages(env, 'alb_target');
  assert.equal(targetImages.length, 1);
  assert.equal(targetImages[0].id, 'img_target_1');
});

test('Album lifecycle operations work with owner scoping and cascade cleanup (mock D1)', async () => {
  const mockDb = createMockD1();
  const env = { VAULT_DB: mockDb };

  const draft = await createAlbum(env, {
    id: 'alb_100',
    ownerId: 'owner_a',
    now: '2026-12-10T05:00:00.000Z'
  });
  assert.equal(draft.status, 'draft');
  assert.equal(draft.shareTokenHash, null);

  const published = await updateAlbumStatus(env, {
    albumId: 'alb_100',
    ownerId: 'owner_a',
    status: 'published',
    shareTokenHash: 'sha256_token_abc',
    now: '2026-12-10T05:05:00.000Z'
  });
  assert.equal(published.status, 'published');
  assert.equal(published.shareTokenHash, 'sha256_token_abc');
  assert.equal(published.publishedAt, '2026-12-10T05:05:00.000Z');

  // Lookup by share_token_hash
  const byToken = await getAlbumByShareTokenHash(env, 'sha256_token_abc');
  assert.equal(byToken.id, 'alb_100');

  // Wrong owner cannot update or delete
  const wrongOwnerUpdate = await updateAlbumStatus(env, {
    albumId: 'alb_100',
    ownerId: 'owner_other',
    status: 'revoked',
    now: '2026-12-10T05:10:00.000Z'
  });
  assert.equal(wrongOwnerUpdate, null);

  const listed = await listAlbumsByOwner(env, 'owner_a', { status: 'published' });
  assert.equal(listed.length, 1);

  const revoked = await updateAlbumStatus(env, {
    albumId: 'alb_100',
    ownerId: 'owner_a',
    status: 'revoked',
    now: '2026-12-10T05:10:00.000Z'
  });
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.shareTokenHash, null);
  assert.equal(revoked.revokedAt, '2026-12-10T05:10:00.000Z');

  const delResult = await deleteAlbumById(env, { albumId: 'alb_100', ownerId: 'owner_a' });
  assert.equal(delResult.deleted, true);
  assert.equal(await getAlbumById(env, 'alb_100'), null);
});

test('Album images preserve original upload ordering via position', async () => {
  const mockDb = createMockD1();
  const env = { VAULT_DB: mockDb };

  await createAlbum(env, {
    id: 'alb_ord',
    ownerId: 'owner_a',
    now: '2026-12-10T05:00:00.000Z'
  });

  await addAlbumImage(env, {
    id: 'img_2',
    albumId: 'alb_ord',
    position: 2,
    r2Key: 'albums/alb_ord/img_2.webp',
    originalFilename: 'third.webp',
    contentType: 'image/webp',
    sizeBytes: 2048,
    now: '2026-12-10T05:01:00.000Z'
  });
  await addAlbumImage(env, {
    id: 'img_0',
    albumId: 'alb_ord',
    position: 0,
    r2Key: 'albums/alb_ord/img_0.jpg',
    originalFilename: 'first.jpg',
    contentType: 'image/jpeg',
    sizeBytes: 1024,
    now: '2026-12-10T05:02:00.000Z'
  });
  await addAlbumImage(env, {
    id: 'img_1',
    albumId: 'alb_ord',
    position: 1,
    r2Key: 'albums/alb_ord/img_1.png',
    originalFilename: 'second.png',
    contentType: 'image/png',
    sizeBytes: 1536,
    now: '2026-12-10T05:03:00.000Z'
  });
  const autoImg = await addAlbumImage(env, {
    id: 'img_3',
    albumId: 'alb_ord',
    r2Key: 'albums/alb_ord/img_3.avif',
    originalFilename: 'fourth.avif',
    contentType: 'image/avif',
    sizeBytes: 4096,
    now: '2026-12-10T05:04:00.000Z'
  });
  assert.equal(autoImg.position, 3);

  const ordered = await listAlbumImages(env, 'alb_ord');
  assert.deepEqual(
    ordered.map((img) => img.id),
    ['img_0', 'img_1', 'img_2', 'img_3']
  );

  const bundle = await getAlbumWithImages(env, 'alb_ord');
  assert.equal(bundle.images.length, 4);
  assert.deepEqual(bundle.images.map((i) => i.position), [0, 1, 2, 3]);

  const removed = await deleteAlbumImageById(env, { imageId: 'img_2', albumId: 'alb_ord' });
  assert.equal(removed.deleted, true);
});

test('Invalid inputs are rejected with 400 INVALID_INPUT before executing D1 queries', async () => {
  const mockDb = createMockD1();
  const env = { VAULT_DB: mockDb };

  await assert.rejects(
    () => createAlbum(env, { id: '   ', ownerId: 'owner_a' }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_INPUT'
  );
  await assert.rejects(
    () => createAlbum(env, { id: 'alb_x', ownerId: 'owner_a', status: 'public' }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_INPUT'
  );
  await assert.rejects(
    () => addAlbumImage(env, {
      id: 'img_bad',
      albumId: 'alb_x',
      position: -1,
      r2Key: 'k',
      originalFilename: 'bad.svg',
      contentType: 'image/svg+xml',
      sizeBytes: 100
    }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_INPUT'
  );
  await assert.rejects(
    () => addAlbumImage(env, {
      id: 'img_zero',
      albumId: 'alb_x',
      position: 0,
      r2Key: 'k',
      originalFilename: 'empty.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 0
    }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_INPUT'
  );
  await assert.rejects(
    () => listAlbumsByOwner(env, 'owner_a', { limit: 500 }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_INPUT'
  );

  assert.equal(mockDb.recordedQueries.length, 0);
});

test('Database exceptions on revocation and lookup are safely masked', async () => {
  const mockDb = createMockD1();
  const env = { VAULT_DB: mockDb };

  await createAlbum(env, {
    id: 'alb_dup',
    ownerId: 'owner_a',
    status: 'published',
    shareTokenHash: 'secret_hash_value',
    now: '2026-12-10T05:00:00.000Z'
  });

  await assert.rejects(
    () => createAlbum(env, {
      id: 'alb_dup_2',
      ownerId: 'owner_a',
      status: 'published',
      shareTokenHash: 'secret_hash_value',
      now: '2026-12-10T05:01:00.000Z'
    }),
    (err) =>
      err instanceof ApiError
      && err.status === 409
      && err.code === 'DATABASE_CONFLICT'
      && !err.message.includes('albums.share_token_hash')
      && !err.message.includes('secret_hash_value')
  );

  const failingEnv = {
    VAULT_DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                throw new Error('SQLITE_CANTOPEN: /internal/d1/storage/secret_db_path');
              }
            };
          }
        };
      },
      async batch() {
        throw new Error('SQLITE_INTERNAL');
      }
    }
  };

  await assert.rejects(
    () => getAlbumById(failingEnv, 'alb_dup'),
    (err) =>
      err instanceof ApiError
      && err.status === 500
      && err.code === 'DATABASE_ERROR'
      && err.message === 'Database operation failed.'
      && !err.message.includes('SQLITE_CANTOPEN')
      && !err.message.includes('secret_db_path')
  );

  await assert.rejects(
    () => updateAlbumStatus(failingEnv, {
      albumId: 'alb_dup',
      ownerId: 'owner_a',
      status: 'revoked',
      now: '2026-12-10T05:02:00.000Z'
    }),
    (err) =>
      err instanceof ApiError
      && err.status === 500
      && err.code === 'DATABASE_ERROR'
      && err.message === 'Database operation failed.'
      && !err.message.includes('SQLITE_CANTOPEN')
      && !err.message.includes('secret_db_path')
  );

  await assert.rejects(
    () => getAlbumByShareTokenHash(failingEnv, 'secret_hash_value'),
    (err) =>
      err instanceof ApiError
      && err.status === 500
      && err.code === 'DATABASE_ERROR'
      && err.message === 'Database operation failed.'
      && !err.message.includes('secret_hash_value')
  );
});

test('Migration 0001_initial_schema.sql defines required tables, FKs, UNIQUE, CHECK, and indexes', () => {
  const migrationPath = path.resolve(process.cwd(), 'migrations/0001_initial_schema.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');

  assert.match(sql, /CREATE TABLE IF NOT EXISTS albums/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS album_images/i);
  assert.match(sql, /share_token_hash TEXT UNIQUE/i);
  assert.match(sql, /status IN \('draft', 'published', 'revoked'\)/i);
  assert.match(sql, /REFERENCES albums\(id\) ON DELETE CASCADE/i);
  assert.match(sql, /UNIQUE \(album_id, position\)/i);
  assert.match(sql, /r2_key TEXT NOT NULL UNIQUE/i);
  assert.match(sql, /position INTEGER NOT NULL CHECK \(position >= 0\)/i);
  assert.match(sql, /size_bytes INTEGER NOT NULL CHECK \(size_bytes > 0\)/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_albums_owner_created/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_album_images_album_position_created/i);
});
