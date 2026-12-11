import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { onRequest as apiMiddleware } from '../functions/api/_middleware.js';
import { onRequest as createAlbumHandler } from '../functions/api/albums/index.js';
import { onRequest as uploadHandler } from '../functions/api/albums/[albumId]/images.js';
import { onRequest as publishHandler } from '../functions/api/albums/[albumId]/publish.js';
import { onRequest as sharePageHandler } from '../functions/a/[shareToken].js';
import { onRequest as mediaHandler } from '../functions/media/[shareToken]/[imageId].js';
import { runCleanupBatch } from '../cleanup-worker/index.js';
import { hashTokenSha256 } from '../functions/api/_lib/auth.js';

const ANIMATED_GIF_2FRAME = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0xff, 0x88,
  0x21, 0xff, 0x0b,
  0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
  0x03, 0x01, 0x00, 0x00, 0x00,
  0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
  0x02, 0x02, 0x84, 0x51, 0x00,
  0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
  0x02, 0x02, 0x8c, 0x53, 0x00,
  0x3b
]);

const FIXTURES = {
  'image/jpeg': new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]),
  'image/png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
  'image/webp': new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
  'image/gif': ANIMATED_GIF_2FRAME,
  'image/avif': new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
    0x6d, 0x69, 0x66, 0x31, 0x61, 0x76, 0x69, 0x66
  ])
};

function createFullMockD1() {
  const albums = new Map();
  const images = new Map();
  const rateLimits = new Map();
  const usageEvents = new Map();
  const adminSessions = new Map();

  function runStatement(sql, params) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('INSERT INTO rate_limits')) {
      const [bucketKey, windowStart] = params;
      const existing = rateLimits.get(bucketKey);
      let count = 1;
      if (existing && existing.window_start === windowStart) {
        count = existing.request_count + 1;
      }
      rateLimits.set(bucketKey, { bucket_key: bucketKey, window_start: windowStart, request_count: count });
      return { results: [{ request_count: count }], meta: { changes: 1 } };
    }

    if (normalized.startsWith('SELECT window_start, request_count FROM rate_limits')) {
      const row = rateLimits.get(params[0]) || null;
      return { results: row ? [row] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith('DELETE FROM rate_limits')) {
      const threshold = params[0];
      let changes = 0;
      for (const [k, v] of rateLimits.entries()) {
        if (v.window_start < threshold) {
          rateLimits.delete(k);
          changes++;
        }
      }
      return { results: [], meta: { changes } };
    }

    if (normalized.startsWith('SELECT COALESCE(SUM(u.size_bytes), 0) AS used_bytes')) {
      const [actorHash, cutoffIso, nowIso] = params;
      const active = [...usageEvents.values()].filter((u) => {
        if (u.actor_hash !== actorHash || u.created_at <= cutoffIso) return false;
        const alb = albums.get(u.album_id);
        if (!alb) return true;
        return alb.status !== 'revoked' && (alb.expires_at === null || alb.expires_at > nowIso);
      });
      const usedBytes = active.reduce((sum, u) => sum + u.size_bytes, 0);
      const oldestAt = active.length > 0 ? active.map((u) => u.created_at).sort()[0] : null;
      return { results: [{ used_bytes: usedBytes, oldest_at: oldestAt }], meta: { changes: 0 } };
    }

    if (normalized.startsWith('INSERT INTO upload_usage_events')) {
      const [id, actorHash, albumId, imageId, sizeBytes, nowIso, checkActor, cutoffIso, checkNow, incomingSize, limitBytes] = params;
      const active = [...usageEvents.values()].filter((u) => {
        if (u.actor_hash !== checkActor || u.created_at <= cutoffIso) return false;
        const alb = albums.get(u.album_id);
        if (!alb) return true;
        return alb.status !== 'revoked' && (alb.expires_at === null || alb.expires_at > checkNow);
      });
      const currentSum = active.reduce((sum, u) => sum + u.size_bytes, 0);
      if (currentSum + incomingSize > limitBytes) {
        return { results: [], meta: { changes: 0 } };
      }
      const row = { id, actor_hash: actorHash, album_id: albumId, image_id: imageId, size_bytes: sizeBytes, created_at: nowIso };
      usageEvents.set(id, row);
      return { results: [row], meta: { changes: 1 } };
    }

    if (normalized.startsWith('DELETE FROM upload_usage_events WHERE image_id = ?')) {
      let changes = 0;
      for (const [k, v] of usageEvents.entries()) {
        if (v.image_id === params[0]) {
          usageEvents.delete(k);
          changes++;
        }
      }
      return { results: [], meta: { changes } };
    }

    if (normalized.startsWith('DELETE FROM upload_usage_events WHERE created_at <= ?')) {
      let changes = 0;
      for (const [k, v] of usageEvents.entries()) {
        if (v.created_at <= params[0]) {
          usageEvents.delete(k);
          changes++;
        }
      }
      return { results: [], meta: { changes } };
    }

    if (normalized.startsWith('DELETE FROM admin_sessions')) {
      let changes = 0;
      for (const [id, s] of adminSessions.entries()) {
        if (s.expires_at <= params[0] || s.revoked_at !== null) {
          adminSessions.delete(id);
          changes++;
        }
      }
      return { results: [], meta: { changes } };
    }

    if (normalized.startsWith('INSERT INTO albums')) {
      const [id, uploadHash, uploadExpiresAt, createdAt, updatedAt] = params;
      const row = {
        id,
        owner_id: null,
        upload_token_hash: uploadHash,
        upload_token_expires_at: uploadExpiresAt,
        share_token_hash: null,
        status: 'draft',
        created_at: createdAt,
        updated_at: updatedAt,
        published_at: null,
        expires_at: null,
        revoked_at: null,
        cleanup_status: 'pending',
        cleanup_attempts: 0,
        cleanup_lock_until: null,
        last_cleanup_error: null
      };
      albums.set(id, row);
      return { results: [row], meta: { changes: 1 } };
    }

    if (normalized.startsWith('SELECT id, owner_id, upload_token_hash') && normalized.includes('FROM albums WHERE id = ?')) {
      const row = albums.get(params[0]) || null;
      return { results: row ? [row] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith('SELECT id, owner_id, share_token_hash') && normalized.includes('FROM albums WHERE share_token_hash = ?')) {
      const match = [...albums.values()].find((a) => a.share_token_hash === params[0]) || null;
      return { results: match ? [match] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith('SELECT COUNT(*) AS image_count')) {
      const albumImgs = [...images.values()].filter((img) => img.album_id === params[0]);
      const totalBytes = albumImgs.reduce((sum, img) => sum + img.size_bytes, 0);
      return { results: [{ image_count: albumImgs.length, total_bytes: totalBytes }], meta: { changes: 0 } };
    }

    if (normalized.startsWith('INSERT INTO album_images') && normalized.includes('AND upload_token_hash = ?')) {
      const [
        id, albumId, , r2Key, originalFilename, contentType, sizeBytes, createdAt,
        checkAlbumId, checkUploadHash, checkNow, , maxImages, , incomingSize, maxBytes
      ] = params;
      const album = albums.get(checkAlbumId);
      const albumImgs = [...images.values()].filter((img) => img.album_id === albumId);
      const totalBytes = albumImgs.reduce((sum, img) => sum + img.size_bytes, 0);

      if (
        !album
        || album.upload_token_hash !== checkUploadHash
        || album.status !== 'draft'
        || (album.upload_token_expires_at && album.upload_token_expires_at <= checkNow)
        || albumImgs.length >= maxImages
        || totalBytes + incomingSize > maxBytes
      ) {
        return { results: [], meta: { changes: 0 } };
      }

      const position = albumImgs.length > 0 ? Math.max(...albumImgs.map((i) => i.position)) + 1 : 0;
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

    if (normalized.startsWith('SELECT id, album_id, position, r2_key') && normalized.includes('WHERE id = ? AND album_id = ?')) {
      const img = images.get(params[0]);
      const match = img && img.album_id === params[1] ? img : null;
      return { results: match ? [match] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith('SELECT id, album_id, position, r2_key') && normalized.includes('WHERE album_id = ? ORDER BY position ASC, created_at ASC')) {
      const rows = [...images.values()]
        .filter((img) => img.album_id === params[0])
        .sort((a, b) => (a.position - b.position) || a.created_at.localeCompare(b.created_at));
      return { results: rows, meta: { changes: 0 } };
    }

    if (normalized.startsWith('SELECT id, r2_key FROM album_images WHERE album_id = ?')) {
      const rows = [...images.values()]
        .filter((img) => img.album_id === params[0])
        .sort((a, b) => a.position - b.position)
        .map((img) => ({ id: img.id, r2_key: img.r2_key }));
      return { results: rows, meta: { changes: 0 } };
    }

    if (normalized.startsWith("UPDATE albums SET status = 'published'")) {
      const [shareHash, updatedAt, publishedAt, expiresAt, albumId, uploadHash, checkNow] = params;
      const album = albums.get(albumId);
      if (
        !album
        || album.upload_token_hash !== uploadHash
        || album.status !== 'draft'
        || (album.upload_token_expires_at && album.upload_token_expires_at <= checkNow)
      ) {
        return { results: [], meta: { changes: 0 } };
      }
      album.status = 'published';
      album.share_token_hash = shareHash;
      album.upload_token_hash = null;
      album.updated_at = updatedAt;
      album.published_at = publishedAt;
      album.expires_at = expiresAt;
      return { results: [album], meta: { changes: 1 } };
    }

    if (normalized.startsWith("UPDATE albums SET cleanup_status = 'processing'") && normalized.includes('WHEN cleanup_attempts = 0 THEN 1')) {
      const [lockUntilIso, nowIso, expCheckIso, lockCheckIso, promoteCutoffIso] = params;
      const getTier = (a) => {
        if (['failed', 'processing'].includes(a.cleanup_status) && a.cleanup_attempts > 0 && a.updated_at <= promoteCutoffIso) {
          return 0;
        }
        if (a.cleanup_attempts === 0) {
          return 1;
        }
        return 2;
      };
      const getRetryTs = (a) => (a.cleanup_attempts > 0 ? a.updated_at : '');

      const candidates = [...albums.values()]
        .filter((a) =>
          a.status === 'published'
          && a.expires_at !== null
          && a.expires_at <= expCheckIso
          && (a.cleanup_lock_until === null || a.cleanup_lock_until <= lockCheckIso)
          && ['pending', 'failed', 'processing'].includes(a.cleanup_status)
        )
        .sort((a, b) =>
          (getTier(a) - getTier(b))
          || (a.cleanup_attempts - b.cleanup_attempts)
          || getRetryTs(a).localeCompare(getRetryTs(b))
          || a.expires_at.localeCompare(b.expires_at)
        )
        .slice(0, 1);

      for (const a of candidates) {
        a.cleanup_status = 'processing';
        a.cleanup_lock_until = lockUntilIso;
        a.cleanup_attempts += 1;
        a.updated_at = nowIso;
      }
      return { results: candidates.map((c) => ({ ...c })), meta: { changes: candidates.length } };
    }

    if (normalized.startsWith("UPDATE albums SET cleanup_status = 'processing'") && normalized.includes('AND cleanup_attempts = 0')) {
      const [lockUntilIso, nowIso, expCheckIso, lockCheckIso, limit] = params;
      const candidates = [...albums.values()]
        .filter((a) =>
          a.status === 'published'
          && a.expires_at !== null
          && a.expires_at <= expCheckIso
          && (a.cleanup_lock_until === null || a.cleanup_lock_until <= lockCheckIso)
          && ['pending', 'processing'].includes(a.cleanup_status)
          && a.cleanup_attempts === 0
        )
        .sort((a, b) => a.expires_at.localeCompare(b.expires_at))
        .slice(0, limit);

      for (const a of candidates) {
        a.cleanup_status = 'processing';
        a.cleanup_lock_until = lockUntilIso;
        a.cleanup_attempts += 1;
        a.updated_at = nowIso;
      }
      return { results: candidates.map((c) => ({ ...c })), meta: { changes: candidates.length } };
    }

    if (normalized.startsWith("UPDATE albums SET cleanup_status = 'processing'") && normalized.includes('AND cleanup_attempts > 0')) {
      const [lockUntilIso, nowIso, expCheckIso, lockCheckIso, limit] = params;
      const candidates = [...albums.values()]
        .filter((a) =>
          a.status === 'published'
          && a.expires_at !== null
          && a.expires_at <= expCheckIso
          && (a.cleanup_lock_until === null || a.cleanup_lock_until <= lockCheckIso)
          && ['pending', 'failed', 'processing'].includes(a.cleanup_status)
          && a.cleanup_attempts > 0
        )
        .sort((a, b) =>
          (a.cleanup_attempts - b.cleanup_attempts)
          || a.updated_at.localeCompare(b.updated_at)
          || a.expires_at.localeCompare(b.expires_at)
        )
        .slice(0, limit);

      for (const a of candidates) {
        a.cleanup_status = 'processing';
        a.cleanup_lock_until = lockUntilIso;
        a.cleanup_attempts += 1;
        a.updated_at = nowIso;
      }
      return { results: candidates.map((c) => ({ ...c })), meta: { changes: candidates.length } };
    }

    if (normalized.startsWith("UPDATE albums SET cleanup_status = 'failed'")) {
      const [updatedAt, albumId] = params;
      const album = albums.get(albumId);
      if (!album) return { results: [], meta: { changes: 0 } };
      album.cleanup_status = 'failed';
      album.cleanup_lock_until = null;
      album.last_cleanup_error = 'R2_DELETE_FAILED';
      album.updated_at = updatedAt;
      return { results: [album], meta: { changes: 1 } };
    }

    if (normalized.startsWith('DELETE FROM albums WHERE id = ?')) {
      const albumId = params[0];
      if (!albums.has(albumId)) return { results: [], meta: { changes: 0 } };
      albums.delete(albumId);
      for (const [imgId, img] of images.entries()) {
        if (img.album_id === albumId) images.delete(imgId);
      }
      return { results: [], meta: { changes: 1 } };
    }

    throw new Error(`Unsupported mock SQL: ${normalized}`);
  }

  return {
    albums,
    images,
    rateLimits,
    usageEvents,
    adminSessions,
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async first() {
          const res = runStatement(sql, bound);
          return res.results[0] || null;
        },
        async all() {
          return runStatement(sql, bound);
        },
        async run() {
          const res = runStatement(sql, bound);
          return { success: true, meta: res.meta };
        }
      };
      return stmt;
    },
    async batch() {
      return [];
    }
  };
}

function createFullMockR2() {
  const objects = new Map();
  const deleteCalls = [];

  return {
    objects,
    deleteCalls,
    async put(key, body, options = {}) {
      const bytes = body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array(body);
      const entry = {
        key,
        bytes,
        size: bytes.byteLength,
        etag: `etag-${key}`,
        httpMetadata: { contentType: options?.httpMetadata?.contentType || null },
        uploaded: new Date().toISOString()
      };
      objects.set(key, entry);
      return entry;
    },
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      const copy = new Uint8Array(entry.bytes);
      return {
        key: entry.key,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          }
        }),
        size: entry.size,
        etag: entry.etag,
        httpMetadata: { ...entry.httpMetadata },
        uploaded: entry.uploaded
      };
    },
    async head(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key: entry.key,
        size: entry.size,
        etag: entry.etag,
        httpMetadata: { ...entry.httpMetadata },
        uploaded: entry.uploaded
      };
    },
    async delete(key) {
      deleteCalls.push(key);
      objects.delete(key);
    }
  };
}

function callApi(handler, request, env, params = {}) {
  const context = {
    request,
    env,
    params,
    data: {},
    next: () => handler(context)
  };
  return apiMiddleware(context);
}

async function readStreamBytes(stream) {
  const reader = stream.getReader();
  const parts = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.byteLength;
  }
  return merged;
}

test('End-to-end anonymous lifecycle: create -> upload all 5 MIMEs -> publish (1h expiry) -> HTML share -> /media GET & HEAD', async () => {
  const db = createFullMockD1();
  const bucket = createFullMockR2();
  const env = { VAULT_DB: db, VAULT_BUCKET: bucket };

  const createRes = await callApi(
    createAlbumHandler,
    new Request('https://imagevault.pages.dev/api/albums', { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.10' } }),
    env
  );
  assert.equal(createRes.status, 201);
  const createdBody = await createRes.json();
  const albumId = createdBody.data.album.id;
  const uploadToken = createdBody.data.uploadToken;
  assert.ok(uploadToken.length >= 32);

  assert.notEqual(db.albums.get(albumId).upload_token_hash, uploadToken);
  assert.equal(db.albums.get(albumId).upload_token_hash, await hashTokenSha256(uploadToken));

  const mimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'];
  const uploadedIds = [];
  for (let i = 0; i < mimes.length; i++) {
    const mime = mimes[i];
    const upRes = await callApi(
      uploadHandler,
      new Request(`https://imagevault.pages.dev/api/albums/${albumId}/images`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${uploadToken}`,
          'Content-Type': mime,
          'X-Image-Filename': `photo_${i}_<script>.bin`,
          'CF-Connecting-IP': '203.0.113.10'
        },
        body: FIXTURES[mime]
      }),
      env,
      { albumId }
    );
    assert.equal(upRes.status, 201);
    const upBody = await upRes.json();
    assert.equal(upBody.data.image.position, i);
    uploadedIds.push(upBody.data.image.id);
  }

  const pubRes = await callApi(
    publishHandler,
    new Request(`https://imagevault.pages.dev/api/albums/${albumId}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uploadToken}`, 'CF-Connecting-IP': '203.0.113.10' }
    }),
    env,
    { albumId }
  );
  assert.equal(pubRes.status, 200);
  const pubBody = await pubRes.json();
  assert.equal(pubBody.data.expiresInSeconds, 3_600);

  const publishedMs = Date.parse(pubBody.data.publishedAt);
  const expiresMs = Date.parse(pubBody.data.expiresAt);
  assert.equal(expiresMs - publishedMs, 60 * 60 * 1000);

  const shareToken = pubBody.data.sharePath.replace('/a/', '');
  assert.notEqual(shareToken, uploadToken);

  const postPublishUpload = await callApi(
    uploadHandler,
    new Request(`https://imagevault.pages.dev/api/albums/${albumId}/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${uploadToken}`,
        'Content-Type': 'image/jpeg',
        'X-Image-Filename': 'late.jpg'
      },
      body: FIXTURES['image/jpeg']
    }),
    env,
    { albumId }
  );
  assert.equal(postPublishUpload.status, 401);

  const shareAsUpload = await callApi(
    uploadHandler,
    new Request(`https://imagevault.pages.dev/api/albums/${albumId}/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${shareToken}`,
        'Content-Type': 'image/jpeg',
        'X-Image-Filename': 'bad.jpg'
      },
      body: FIXTURES['image/jpeg']
    }),
    env,
    { albumId }
  );
  assert.equal(shareAsUpload.status, 401);

  const shareRes = await sharePageHandler({
    request: new Request(`https://imagevault.pages.dev/a/${shareToken}`, { method: 'GET' }),
    env,
    params: { shareToken }
  });
  assert.equal(shareRes.status, 200);
  assert.equal(shareRes.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(shareRes.headers.get('Cache-Control'), 'no-store, no-cache, must-revalidate');

  const html = await shareRes.text();
  assert.equal(html.includes(uploadToken), false);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('&lt;script&gt;'), true);
  for (let i = 0; i < uploadedIds.length; i++) {
    assert.equal(html.includes(`<img src="/media/${shareToken}/${uploadedIds[i]}"`), true);
  }
  assert.ok(html.indexOf(uploadedIds[0]) < html.indexOf(uploadedIds[1]));
  assert.ok(html.indexOf(uploadedIds[3]) < html.indexOf(uploadedIds[4]));

  for (let i = 0; i < mimes.length; i++) {
    const mime = mimes[i];
    const imageId = uploadedIds[i];

    const headRes = await mediaHandler({
      request: new Request(`https://imagevault.pages.dev/media/${shareToken}/${imageId}`, { method: 'HEAD' }),
      env,
      params: { shareToken, imageId }
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('Content-Type'), mime);
    assert.equal(headRes.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(headRes.headers.get('Cache-Control'), 'no-store, no-cache, must-revalidate');
    assert.equal(headRes.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(headRes.body, null);

    const getRes = await mediaHandler({
      request: new Request(`https://imagevault.pages.dev/media/${shareToken}/${imageId}`, { method: 'GET' }),
      env,
      params: { shareToken, imageId }
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('Content-Type'), mime);
    const receivedBytes = await readStreamBytes(getRes.body);
    assert.deepEqual(receivedBytes, FIXTURES[mime]);
  }

  const badImgRes = await mediaHandler({
    request: new Request(`https://imagevault.pages.dev/media/${shareToken}/img_does_not_exist`, { method: 'GET' }),
    env,
    params: { shareToken, imageId: 'img_does_not_exist' }
  });
  assert.equal(badImgRes.status, 404);

  const badTokRes = await mediaHandler({
    request: new Request(`https://imagevault.pages.dev/media/invalid_share_token_0123456789abcdef_0123/${uploadedIds[0]}`, { method: 'GET' }),
    env,
    params: { shareToken: 'invalid_share_token_0123456789abcdef_0123', imageId: uploadedIds[0] }
  });
  assert.equal(badTokRes.status, 404);

  db.albums.get(albumId).expires_at = new Date(Date.now() - 1000).toISOString();

  const expiredShareRes = await sharePageHandler({
    request: new Request(`https://imagevault.pages.dev/a/${shareToken}`, { method: 'GET' }),
    env,
    params: { shareToken }
  });
  assert.equal(expiredShareRes.status, 410);

  const expiredMediaRes = await mediaHandler({
    request: new Request(`https://imagevault.pages.dev/media/${shareToken}/${uploadedIds[0]}`, { method: 'GET' }),
    env,
    params: { shareToken, imageId: uploadedIds[0] }
  });
  assert.equal(expiredMediaRes.status, 410);
});

test('1-hour expiration starts strictly from publish time, enforces immediate 410 cutoff, and cleans asynchronously', async () => {
  const db = createFullMockD1();
  const bucket = createFullMockR2();
  const env = { VAULT_DB: db, VAULT_BUCKET: bucket };
  const realDateNow = Date.now;
  let fakeNowMs = Date.UTC(2026, 11, 11, 10, 0, 0);
  Date.now = () => fakeNowMs;

  try {
    const createRes = await callApi(
      createAlbumHandler,
      new Request('https://imagevault.pages.dev/api/albums', { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.55' } }),
      env
    );
    assert.equal(createRes.status, 201);
    const { album, uploadToken } = (await createRes.json()).data;
    assert.equal(db.albums.get(album.id).expires_at, null);

    fakeNowMs += 25 * 60 * 1000;
    const upRes = await callApi(
      uploadHandler,
      new Request(`https://imagevault.pages.dev/api/albums/${album.id}/images`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${uploadToken}`,
          'Content-Type': 'image/png',
          'X-Image-Filename': 'timed.png',
          'CF-Connecting-IP': '203.0.113.55'
        },
        body: FIXTURES['image/png']
      }),
      env,
      { albumId: album.id }
    );
    assert.equal(upRes.status, 201);
    const imageId = (await upRes.json()).data.image.id;
    assert.equal(db.albums.get(album.id).expires_at, null);

    fakeNowMs += 20 * 60 * 1000;
    const pubRes = await callApi(
      publishHandler,
      new Request(`https://imagevault.pages.dev/api/albums/${album.id}/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${uploadToken}`, 'CF-Connecting-IP': '203.0.113.55' }
      }),
      env,
      { albumId: album.id }
    );
    assert.equal(pubRes.status, 200);
    const pubData = (await pubRes.json()).data;
    const shareToken = pubData.sharePath.replace('/a/', '');
    assert.equal(pubData.publishedAt, '2026-12-11T10:45:00.000Z');
    assert.equal(pubData.expiresAt, '2026-12-11T11:45:00.000Z');
    assert.equal(pubData.expiresInSeconds, 3_600);

    fakeNowMs = Date.UTC(2026, 11, 11, 11, 44, 59);
    const beforeExpiryShare = await sharePageHandler({
      request: new Request(`https://imagevault.pages.dev/a/${shareToken}`, { method: 'GET' }),
      env,
      params: { shareToken }
    });
    assert.equal(beforeExpiryShare.status, 200);

    const beforeExpiryMedia = await mediaHandler({
      request: new Request(`https://imagevault.pages.dev/media/${shareToken}/${imageId}`, { method: 'GET' }),
      env,
      params: { shareToken, imageId }
    });
    assert.equal(beforeExpiryMedia.status, 200);

    fakeNowMs = Date.UTC(2026, 11, 11, 11, 45, 0);
    for (const method of ['GET', 'HEAD']) {
      const shareCutoff = await sharePageHandler({
        request: new Request(`https://imagevault.pages.dev/a/${shareToken}`, { method }),
        env,
        params: { shareToken }
      });
      assert.equal(shareCutoff.status, 410);

      const mediaCutoff = await mediaHandler({
        request: new Request(`https://imagevault.pages.dev/media/${shareToken}/${imageId}`, { method }),
        env,
        params: { shareToken, imageId }
      });
      assert.equal(mediaCutoff.status, 410);
    }

    const cleanupSummary = await runCleanupBatch(env, { nowMs: fakeNowMs });
    assert.equal(cleanupSummary.deletedAlbums, 1);
    assert.equal(cleanupSummary.deletedObjects, 1);
    assert.equal(db.albums.has(album.id), false);
    assert.equal(db.images.has(imageId), false);
    assert.equal(bucket.objects.size, 0);
  } finally {
    Date.now = realDateNow;
  }
});

test('Empty album publish is rejected with 400 EMPTY_ALBUM and missing R2 object fails publish with 409', async () => {
  const db = createFullMockD1();
  const bucket = createFullMockR2();
  const env = { VAULT_DB: db, VAULT_BUCKET: bucket };

  const createRes = await callApi(
    createAlbumHandler,
    new Request('https://imagevault.pages.dev/api/albums', { method: 'POST' }),
    env
  );
  const { album, uploadToken } = (await createRes.json()).data;

  const emptyPubRes = await callApi(
    publishHandler,
    new Request(`https://imagevault.pages.dev/api/albums/${album.id}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uploadToken}` }
    }),
    env,
    { albumId: album.id }
  );
  assert.equal(emptyPubRes.status, 400);
  assert.equal((await emptyPubRes.json()).error.code, 'EMPTY_ALBUM');

  const upRes = await callApi(
    uploadHandler,
    new Request(`https://imagevault.pages.dev/api/albums/${album.id}/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${uploadToken}`,
        'Content-Type': 'image/jpeg',
        'X-Image-Filename': 'test.jpg'
      },
      body: FIXTURES['image/jpeg']
    }),
    env,
    { albumId: album.id }
  );
  assert.equal(upRes.status, 201);
  bucket.objects.clear();

  const incompletePubRes = await callApi(
    publishHandler,
    new Request(`https://imagevault.pages.dev/api/albums/${album.id}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uploadToken}` }
    }),
    env,
    { albumId: album.id }
  );
  assert.equal(incompletePubRes.status, 409);
  assert.equal((await incompletePubRes.json()).error.code, 'INCOMPLETE_UPLOAD');
});

test('Cleanup worker deletes expired R2 objects then cascades D1 while preserving non-expired albums', async () => {
  const db = createFullMockD1();
  const bucket = createFullMockR2();
  const env = { VAULT_DB: db, VAULT_BUCKET: bucket };
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  db.albums.set('alb_exp', {
    id: 'alb_exp',
    owner_id: null,
    upload_token_hash: null,
    upload_token_expires_at: null,
    share_token_hash: 'exp_hash',
    status: 'published',
    created_at: '2026-12-10T10:00:00.000Z',
    updated_at: '2026-12-10T10:00:00.000Z',
    published_at: '2026-12-10T10:00:00.000Z',
    expires_at: '2026-12-10T11:00:00.000Z',
    revoked_at: null,
    cleanup_status: 'pending',
    cleanup_attempts: 0,
    cleanup_lock_until: null,
    last_cleanup_error: null
  });
  db.images.set('img_e1', {
    id: 'img_e1',
    album_id: 'alb_exp',
    position: 0,
    r2_key: 'albums/alb_exp/img_e1',
    original_filename: 'e1.jpg',
    content_type: 'image/jpeg',
    size_bytes: 8,
    created_at: '2026-12-10T10:00:00.000Z'
  });
  await bucket.put('albums/alb_exp/img_e1', FIXTURES['image/jpeg'], { httpMetadata: { contentType: 'image/jpeg' } });

  db.albums.set('alb_live', {
    id: 'alb_live',
    owner_id: null,
    upload_token_hash: null,
    upload_token_expires_at: null,
    share_token_hash: 'live_hash',
    status: 'published',
    created_at: '2026-12-10T11:30:00.000Z',
    updated_at: '2026-12-10T11:30:00.000Z',
    published_at: '2026-12-10T11:30:00.000Z',
    expires_at: '2026-12-10T12:30:00.000Z',
    revoked_at: null,
    cleanup_status: 'pending',
    cleanup_attempts: 0,
    cleanup_lock_until: null,
    last_cleanup_error: null
  });
  db.images.set('img_l1', {
    id: 'img_l1',
    album_id: 'alb_live',
    position: 0,
    r2_key: 'albums/alb_live/img_l1',
    original_filename: 'l1.png',
    content_type: 'image/png',
    size_bytes: 9,
    created_at: '2026-12-10T11:30:00.000Z'
  });
  await bucket.put('albums/alb_live/img_l1', FIXTURES['image/png'], { httpMetadata: { contentType: 'image/png' } });

  const summary = await runCleanupBatch(env, { nowMs });
  assert.equal(summary.claimedCount, 1);
  assert.equal(summary.deletedAlbums, 1);
  assert.equal(summary.deletedObjects, 1);

  assert.equal(db.albums.has('alb_exp'), false);
  assert.equal(db.images.has('img_e1'), false);
  assert.equal(bucket.objects.has('albums/alb_exp/img_e1'), false);

  assert.equal(db.albums.has('alb_live'), true);
  assert.equal(db.images.has('img_l1'), true);
  assert.equal(bucket.objects.has('albums/alb_live/img_l1'), true);

  const secondRun = await runCleanupBatch(env, { nowMs: nowMs + 1000 });
  assert.equal(secondRun.claimedCount, 0);
});

test('Cleanup worker preserves D1 on R2 failure, supports partial retry, avoids starvation, and enforces atomic lock', async () => {
  const db = createFullMockD1();
  const baseBucket = createFullMockR2();
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  db.albums.set('alb_partial', {
    id: 'alb_partial',
    owner_id: null,
    upload_token_hash: null,
    upload_token_expires_at: null,
    share_token_hash: 'partial_hash',
    status: 'published',
    created_at: '2026-12-10T10:00:00.000Z',
    updated_at: '2026-12-10T10:00:00.000Z',
    published_at: '2026-12-10T10:00:00.000Z',
    expires_at: '2026-12-10T11:00:00.000Z',
    revoked_at: null,
    cleanup_status: 'pending',
    cleanup_attempts: 0,
    cleanup_lock_until: null,
    last_cleanup_error: null
  });
  db.images.set('img_p1', {
    id: 'img_p1',
    album_id: 'alb_partial',
    position: 0,
    r2_key: 'albums/alb_partial/img_p1',
    original_filename: 'p1.jpg',
    content_type: 'image/jpeg',
    size_bytes: 8,
    created_at: '2026-12-10T10:00:00.000Z'
  });
  db.images.set('img_p2', {
    id: 'img_p2',
    album_id: 'alb_partial',
    position: 1,
    r2_key: 'albums/alb_partial/img_p2',
    original_filename: 'p2.png',
    content_type: 'image/png',
    size_bytes: 9,
    created_at: '2026-12-10T10:01:00.000Z'
  });
  await baseBucket.put('albums/alb_partial/img_p1', FIXTURES['image/jpeg'], { httpMetadata: { contentType: 'image/jpeg' } });
  await baseBucket.put('albums/alb_partial/img_p2', FIXTURES['image/png'], { httpMetadata: { contentType: 'image/png' } });

  let failSecondDelete = true;
  const flakyBucket = {
    ...baseBucket,
    async delete(key) {
      if (failSecondDelete && key === 'albums/alb_partial/img_p2') {
        throw new Error('R2_TRANSIENT_FAILURE');
      }
      return baseBucket.delete(key);
    }
  };

  const origErr = console.error;
  console.error = () => {};
  try {
    const run1 = await runCleanupBatch({ VAULT_DB: db, VAULT_BUCKET: flakyBucket }, { nowMs });
    assert.equal(run1.claimedCount, 1);
    assert.equal(run1.failedAlbums, 1);
    assert.equal(run1.deletedAlbums, 0);

    assert.equal(db.albums.has('alb_partial'), true);
    assert.equal(db.albums.get('alb_partial').cleanup_status, 'failed');
    assert.equal(db.albums.get('alb_partial').cleanup_attempts, 1);
    assert.equal(baseBucket.objects.has('albums/alb_partial/img_p1'), false);
    assert.equal(baseBucket.objects.has('albums/alb_partial/img_p2'), true);

    db.albums.set('alb_fresh_exp', {
      id: 'alb_fresh_exp',
      owner_id: null,
      upload_token_hash: null,
      upload_token_expires_at: null,
      share_token_hash: 'fresh_exp_hash',
      status: 'published',
      created_at: '2026-12-10T10:30:00.000Z',
      updated_at: '2026-12-10T10:30:00.000Z',
      published_at: '2026-12-10T10:30:00.000Z',
      expires_at: '2026-12-10T11:30:00.000Z',
      revoked_at: null,
      cleanup_status: 'pending',
      cleanup_attempts: 0,
      cleanup_lock_until: null,
      last_cleanup_error: null
    });
    const freshBatch = await runCleanupBatch({ VAULT_DB: db, VAULT_BUCKET: flakyBucket }, { nowMs: nowMs + 5000, batchSize: 1 });
    assert.equal(freshBatch.deletedAlbums, 1);
    assert.equal(db.albums.has('alb_fresh_exp'), false);

    db.albums.get('alb_partial').cleanup_lock_until = new Date(nowMs + 120_000).toISOString();
    const lockedRun = await runCleanupBatch({ VAULT_DB: db, VAULT_BUCKET: flakyBucket }, { nowMs: nowMs + 10_000 });
    assert.equal(lockedRun.claimedCount, 0);

    failSecondDelete = false;
    const retryRun = await runCleanupBatch({ VAULT_DB: db, VAULT_BUCKET: flakyBucket }, { nowMs: nowMs + 180_000 });
    assert.equal(retryRun.claimedCount, 1);
    assert.equal(retryRun.deletedAlbums, 1);
    assert.equal(db.albums.has('alb_partial'), false);
    assert.equal(db.images.size, 0);
    assert.equal(baseBucket.objects.size, 0);
  } finally {
    console.error = origErr;
  }
});

test('Fair scheduling prevents starvation for both failed and stale processing albums even when fresh expires_at is older', async () => {
  const db = createFullMockD1();
  const bucket = createFullMockR2();
  const env = { VAULT_DB: db, VAULT_BUCKET: bucket };
  const baseMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  db.albums.set('alb_retry_fair', {
    id: 'alb_retry_fair',
    owner_id: null,
    upload_token_hash: null,
    upload_token_expires_at: null,
    share_token_hash: 'retry_fair_hash',
    status: 'published',
    created_at: '2026-12-10T10:00:00.000Z',
    updated_at: '2026-12-10T11:59:00.000Z',
    published_at: '2026-12-10T10:00:00.000Z',
    expires_at: '2026-12-10T11:00:00.000Z',
    revoked_at: null,
    cleanup_status: 'failed',
    cleanup_attempts: 2,
    cleanup_lock_until: null,
    last_cleanup_error: 'R2_DELETE_FAILED'
  });

  for (let i = 0; i < 12; i++) {
    const expIso = new Date(baseMs - (12 - i) * 60_000).toISOString();
    db.albums.set(`alb_flood_${i}`, {
      id: `alb_flood_${i}`,
      owner_id: null,
      upload_token_hash: null,
      upload_token_expires_at: null,
      share_token_hash: `flood_hash_${i}`,
      status: 'published',
      created_at: expIso,
      updated_at: expIso,
      published_at: expIso,
      expires_at: expIso,
      revoked_at: null,
      cleanup_status: 'pending',
      cleanup_attempts: 0,
      cleanup_lock_until: null,
      last_cleanup_error: null
    });
  }

  const batchRes = await runCleanupBatch(env, { nowMs: baseMs, batchSize: 10 });
  assert.equal(batchRes.claimedCount, 10);
  assert.equal(batchRes.deletedAlbums, 10);
  assert.equal(db.albums.has('alb_retry_fair'), false);
  const remainingFresh = [...db.albums.keys()].filter((k) => k.startsWith('alb_flood_'));
  assert.equal(remainingFresh.length, 3);

  db.albums.clear();
  db.albums.set('alb_stale_processing', {
    id: 'alb_stale_processing',
    owner_id: null,
    upload_token_hash: null,
    upload_token_expires_at: null,
    share_token_hash: 'stale_proc_hash',
    status: 'published',
    created_at: '2026-12-10T09:50:00.000Z',
    updated_at: new Date(baseMs - 6 * 60_000).toISOString(),
    published_at: '2026-12-10T09:50:00.000Z',
    expires_at: '2026-12-10T10:50:00.000Z',
    revoked_at: null,
    cleanup_status: 'processing',
    cleanup_attempts: 1,
    cleanup_lock_until: new Date(baseMs - 2 * 60_000).toISOString(),
    last_cleanup_error: null
  });
  for (let i = 0; i < 2; i++) {
    const muchOlderExpiresAt = new Date(baseMs - (120 - i) * 60_000).toISOString();
    db.albums.set(`alb_older_fresh_proc_${i}`, {
      id: `alb_older_fresh_proc_${i}`,
      owner_id: null,
      upload_token_hash: null,
      upload_token_expires_at: null,
      share_token_hash: `older_fresh_proc_hash_${i}`,
      status: 'published',
      created_at: muchOlderExpiresAt,
      updated_at: muchOlderExpiresAt,
      published_at: muchOlderExpiresAt,
      expires_at: muchOlderExpiresAt,
      revoked_at: null,
      cleanup_status: 'pending',
      cleanup_attempts: 0,
      cleanup_lock_until: null,
      last_cleanup_error: null
    });
  }

  const stalePromotedRun = await runCleanupBatch(env, { nowMs: baseMs, batchSize: 1 });
  assert.equal(stalePromotedRun.deletedAlbums, 1);
  assert.equal(db.albums.has('alb_stale_processing'), false);
  assert.equal(db.albums.has('alb_older_fresh_proc_0'), true);
  assert.equal(db.albums.has('alb_older_fresh_proc_1'), true);

  db.albums.clear();
  db.albums.set('alb_aged_failed', {
    id: 'alb_aged_failed',
    owner_id: null,
    upload_token_hash: null,
    upload_token_expires_at: null,
    share_token_hash: 'aged_failed_hash',
    status: 'published',
    created_at: '2026-12-10T09:50:00.000Z',
    updated_at: new Date(baseMs - 6 * 60_000).toISOString(),
    published_at: '2026-12-10T09:50:00.000Z',
    expires_at: '2026-12-10T10:50:00.000Z',
    revoked_at: null,
    cleanup_status: 'failed',
    cleanup_attempts: 2,
    cleanup_lock_until: null,
    last_cleanup_error: 'R2_DELETE_FAILED'
  });
  for (let i = 0; i < 2; i++) {
    const muchOlderExpiresAt = new Date(baseMs - (120 - i) * 60_000).toISOString();
    db.albums.set(`alb_older_fresh_fail_${i}`, {
      id: `alb_older_fresh_fail_${i}`,
      owner_id: null,
      upload_token_hash: null,
      upload_token_expires_at: null,
      share_token_hash: `older_fresh_fail_hash_${i}`,
      status: 'published',
      created_at: muchOlderExpiresAt,
      updated_at: muchOlderExpiresAt,
      published_at: muchOlderExpiresAt,
      expires_at: muchOlderExpiresAt,
      revoked_at: null,
      cleanup_status: 'pending',
      cleanup_attempts: 0,
      cleanup_lock_until: null,
      last_cleanup_error: null
    });
  }

  const failedPromotedRun = await runCleanupBatch(env, { nowMs: baseMs, batchSize: 1 });
  assert.equal(failedPromotedRun.deletedAlbums, 1);
  assert.equal(db.albums.has('alb_aged_failed'), false);
  assert.equal(db.albums.has('alb_older_fresh_fail_0'), true);
  assert.equal(db.albums.has('alb_older_fresh_fail_1'), true);

  db.albums.clear();
  db.albums.set('alb_active_lock', {
    id: 'alb_active_lock',
    owner_id: null,
    upload_token_hash: null,
    upload_token_expires_at: null,
    share_token_hash: 'active_lock_hash',
    status: 'published',
    created_at: '2026-12-10T09:50:00.000Z',
    updated_at: new Date(baseMs - 10 * 60_000).toISOString(),
    published_at: '2026-12-10T09:50:00.000Z',
    expires_at: '2026-12-10T10:50:00.000Z',
    revoked_at: null,
    cleanup_status: 'processing',
    cleanup_attempts: 1,
    cleanup_lock_until: new Date(baseMs + 120_000).toISOString(),
    last_cleanup_error: null
  });

  const activeLockRun = await runCleanupBatch(env, { nowMs: baseMs, batchSize: 1 });
  assert.equal(activeLockRun.claimedCount, 0);
  assert.equal(db.albums.has('alb_active_lock'), true);
  assert.equal(db.albums.get('alb_active_lock').cleanup_attempts, 1);
});

test('Concurrent cleanup invocations never claim or double-process the same album', async () => {
  const db = createFullMockD1();
  const bucket = createFullMockR2();
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  for (let i = 0; i < 2; i++) {
    db.albums.set(`alb_conc_${i}`, {
      id: `alb_conc_${i}`,
      owner_id: null,
      upload_token_hash: null,
      upload_token_expires_at: null,
      share_token_hash: `conc_hash_${i}`,
      status: 'published',
      created_at: '2026-12-10T10:00:00.000Z',
      updated_at: '2026-12-10T10:00:00.000Z',
      published_at: '2026-12-10T10:00:00.000Z',
      expires_at: '2026-12-10T11:00:00.000Z',
      revoked_at: null,
      cleanup_status: 'pending',
      cleanup_attempts: 0,
      cleanup_lock_until: null,
      last_cleanup_error: null
    });
  }

  const [r1, r2] = await Promise.all([
    runCleanupBatch({ VAULT_DB: db, VAULT_BUCKET: bucket }, { nowMs, batchSize: 2 }),
    runCleanupBatch({ VAULT_DB: db, VAULT_BUCKET: bucket }, { nowMs, batchSize: 2 })
  ]);

  assert.equal(r1.claimedCount + r2.claimedCount, 2);
  assert.equal(r1.deletedAlbums + r2.deletedAlbums, 2);
  assert.equal(db.albums.size, 0);
});

test('Rate limiter blocks excessive creation, hides raw IP, and cleanup prunes both 5m and 10m expired buckets', async () => {
  const db = createFullMockD1();
  const bucket = createFullMockR2();
  const env = { VAULT_DB: db, VAULT_BUCKET: bucket };
  const rawIp = '198.51.100.42';

  for (let i = 0; i < 10; i++) {
    const res = await callApi(
      createAlbumHandler,
      new Request('https://imagevault.pages.dev/api/albums', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': rawIp }
      }),
      env
    );
    assert.equal(res.status, 201);
  }

  const blockedRes = await callApi(
    createAlbumHandler,
    new Request('https://imagevault.pages.dev/api/albums', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': rawIp }
    }),
    env
  );
  assert.equal(blockedRes.status, 429);
  assert.ok(blockedRes.headers.get('Retry-After'));

  await sharePageHandler({
    request: new Request('https://imagevault.pages.dev/a/invalid_short', {
      method: 'GET',
      headers: { 'CF-Connecting-IP': rawIp }
    }),
    env,
    params: { shareToken: 'invalid_short' }
  });

  const serialized = JSON.stringify([...db.rateLimits.entries()]);
  assert.equal(serialized.includes(rawIp), false);
  assert.equal(db.rateLimits.size, 2);

  await runCleanupBatch(env, { nowMs: Date.now() + 2 * 60 * 60 * 1000 });
  assert.equal(db.rateLimits.size, 0);
});

test('Migration 0002_anonymous_album_expiration.sql preserves album_images without ON DELETE CASCADE wipe and uses 1h backfill', () => {
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'migrations/0002_anonymous_album_expiration.sql'),
    'utf8'
  );
  assert.match(sql, /CREATE TABLE album_images_backup/i);
  assert.match(sql, /DROP TABLE album_images;/i);
  assert.match(sql, /DROP TABLE albums;/i);
  assert.match(sql, /datetime\(published_at, '\+1 hour'\)/i);
  assert.match(sql, /upload_token_hash TEXT UNIQUE/i);
  assert.match(sql, /expires_at TEXT/i);
  assert.match(sql, /cleanup_status TEXT/i);
  assert.match(sql, /cleanup_attempts INTEGER/i);
  assert.match(sql, /cleanup_lock_until TEXT/i);
  assert.match(sql, /last_cleanup_error TEXT/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS rate_limits/i);
});
