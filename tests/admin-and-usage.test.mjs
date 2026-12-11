import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequest as apiMiddleware } from '../functions/api/_middleware.js';
import { onRequest as usageHandler } from '../functions/api/usage.js';
import { onRequest as createAlbumHandler } from '../functions/api/albums/index.js';
import { onRequest as uploadHandler } from '../functions/api/albums/[albumId]/images.js';
import { onRequest as publishHandler } from '../functions/api/albums/[albumId]/publish.js';
import { onRequest as sharePageHandler } from '../functions/a/[shareToken].js';
import { onRequest as mediaHandler } from '../functions/media/[shareToken]/[imageId].js';
import { onRequest as adminLoginHandler } from '../functions/api/admin/login.js';
import { onRequest as adminLogoutHandler } from '../functions/api/admin/logout.js';
import { onRequest as adminSessionHandler } from '../functions/api/admin/session.js';
import { onRequest as adminOverviewHandler } from '../functions/api/admin/overview.js';
import { onRequest as adminAlbumsHandler } from '../functions/api/admin/albums/index.js';
import { onRequest as adminAlbumDeleteHandler } from '../functions/api/admin/albums/[albumId].js';
import { onRequest as adminAlbumRevokeHandler } from '../functions/api/admin/albums/[albumId]/revoke.js';
import { onRequest as adminImagesHandler } from '../functions/api/admin/images/index.js';
import { onRequest as adminImageItemHandler } from '../functions/api/admin/images/[imageId].js';
import { onRequest as adminCleanupHandler } from '../functions/api/admin/cleanup.js';
import { runCleanupBatch } from '../cleanup-worker/index.js';
import { hashTokenSha256 } from '../functions/api/_lib/auth.js';
import { HOURLY_UPLOAD_LIMIT_BYTES } from '../functions/api/_lib/usage.js';

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function makePbkdf2Hash(code, iterations = 10_000) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(code),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    256
  );
  return `pbkdf2_sha256$${iterations}$${toBase64Url(salt)}$${toBase64Url(new Uint8Array(bits))}`;
}

function makePngBytes(sizeBytes) {
  const out = new Uint8Array(sizeBytes);
  out.set(PNG_SIG, 0);
  return out;
}

function extractCookiePair(setCookieHeader) {
  assert.ok(setCookieHeader);
  return setCookieHeader.split(';')[0].trim();
}

function createAdminMockD1() {
  const albums = new Map();
  const images = new Map();
  const rateLimits = new Map();
  const usageEvents = new Map();
  const adminSessions = new Map();

  function runStatement(sql, params) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    // Rate limits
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

    // Admin sessions
    if (normalized.startsWith('INSERT INTO admin_sessions')) {
      const [id, tokenHash, createdAt, expiresAt] = params;
      const row = { id, session_token_hash: tokenHash, created_at: createdAt, expires_at: expiresAt, revoked_at: null };
      adminSessions.set(id, row);
      return { results: [row], meta: { changes: 1 } };
    }
    if (normalized.startsWith('SELECT id, created_at, expires_at, revoked_at FROM admin_sessions')) {
      const [tokenHash, nowIso] = params;
      const match = [...adminSessions.values()].find(
        (s) => s.session_token_hash === tokenHash && s.revoked_at === null && s.expires_at > nowIso
      ) || null;
      return { results: match ? [match] : [], meta: { changes: 0 } };
    }
    if (normalized.startsWith('UPDATE admin_sessions SET revoked_at = ?')) {
      const [nowIso, tokenHash] = params;
      let changes = 0;
      for (const s of adminSessions.values()) {
        if (s.session_token_hash === tokenHash && s.revoked_at === null) {
          s.revoked_at = nowIso;
          changes++;
        }
      }
      return { results: [], meta: { changes } };
    }
    if (normalized.startsWith('DELETE FROM admin_sessions')) {
      const [nowIso] = params;
      let changes = 0;
      for (const [id, s] of adminSessions.entries()) {
        if (s.expires_at <= nowIso || s.revoked_at !== null) {
          adminSessions.delete(id);
          changes++;
        }
      }
      return { results: [], meta: { changes } };
    }

    // Hourly upload usage events
    if (normalized.startsWith('SELECT COALESCE(SUM(u.size_bytes), 0) AS used_bytes')) {
      const [actorHash, cutoffIso, nowIso] = params;
      const active = [...usageEvents.values()].filter((u) => {
        if (u.actor_hash !== actorHash || u.created_at <= cutoffIso) return false;
        const alb = albums.get(u.album_id);
        if (!alb) return true;
        return alb.status !== 'revoked' && (alb.expires_at === null || alb.expires_at > nowIso);
      });
      const usedBytes = active.reduce((sum, u) => sum + u.size_bytes, 0);
      const oldestAt = active.length > 0
        ? active.map((u) => u.created_at).sort()[0]
        : null;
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
    if (normalized.startsWith('DELETE FROM upload_usage_events WHERE album_id = ?')) {
      let changes = 0;
      for (const [k, v] of usageEvents.entries()) {
        if (v.album_id === params[0]) {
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

    // Admin overview queries
    if (normalized.startsWith('SELECT COUNT(*) AS total_albums')) {
      const [nowIso] = params;
      const all = [...albums.values()];
      return {
        results: [{
          total_albums: all.length,
          draft_albums: all.filter((a) => a.status === 'draft').length,
          published_albums: all.filter((a) => a.status === 'published').length,
          revoked_albums: all.filter((a) => a.status === 'revoked').length,
          expired_pending_cleanup: all.filter((a) => a.status === 'published' && a.expires_at && a.expires_at <= nowIso).length,
          cleanup_failed_albums: all.filter((a) => a.cleanup_status === 'failed').length
        }],
        meta: { changes: 0 }
      };
    }
    if (normalized.startsWith('SELECT COUNT(*) AS total_images')) {
      const all = [...images.values()];
      return {
        results: [{ total_images: all.length, total_stored_bytes: all.reduce((s, i) => s + i.size_bytes, 0) }],
        meta: { changes: 0 }
      };
    }
    if (normalized.startsWith('SELECT COALESCE(SUM(size_bytes), 0) AS hourly_window_bytes')) {
      const [cutoffIso] = params;
      const sum = [...usageEvents.values()]
        .filter((u) => u.created_at > cutoffIso)
        .reduce((s, u) => s + u.size_bytes, 0);
      return { results: [{ hourly_window_bytes: sum }], meta: { changes: 0 } };
    }

    // Admin list albums / images
    if (normalized.startsWith('SELECT a.id, a.status, a.created_at')) {
      const hasStatus = normalized.includes('WHERE a.status = ?');
      const statusFilter = hasStatus ? params[0] : null;
      const limit = hasStatus ? params[1] : params[0];
      const offset = hasStatus ? params[2] : params[1];
      const rows = [...albums.values()]
        .filter((a) => !statusFilter || a.status === statusFilter)
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(offset, offset + limit)
        .map((a) => {
          const imgs = [...images.values()].filter((i) => i.album_id === a.id);
          return {
            ...a,
            image_count: imgs.length,
            total_bytes: imgs.reduce((s, i) => s + i.size_bytes, 0)
          };
        });
      return { results: rows, meta: { changes: 0 } };
    }
    if (normalized.startsWith('SELECT i.id, i.album_id, i.position, i.original_filename')) {
      const [limit, offset] = params;
      const rows = [...images.values()]
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.position - b.position)
        .slice(offset, offset + limit)
        .map((i) => {
          const alb = albums.get(i.album_id);
          return {
            ...i,
            album_status: alb?.status || 'draft',
            album_expires_at: alb?.expires_at || null
          };
        });
      return { results: rows, meta: { changes: 0 } };
    }
    if (normalized.startsWith('SELECT id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at FROM album_images WHERE id = ?')) {
      const row = images.get(params[0]) || null;
      return { results: row ? [row] : [], meta: { changes: 0 } };
    }
    if (normalized.startsWith('DELETE FROM album_images WHERE id = ?')) {
      const deleted = images.delete(params[0]);
      return { results: [], meta: { changes: deleted ? 1 : 0 } };
    }

    // Standard album & image queries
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
      return {
        results: [{ image_count: albumImgs.length, total_bytes: albumImgs.reduce((s, i) => s + i.size_bytes, 0) }],
        meta: { changes: 0 }
      };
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
      if (!album || album.upload_token_hash !== uploadHash || album.status !== 'draft' || (album.upload_token_expires_at && album.upload_token_expires_at <= checkNow)) {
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
    if (normalized.startsWith("UPDATE albums SET status = 'revoked'")) {
      const [updatedAt, revokedAt, albumId] = params;
      const album = albums.get(albumId);
      if (!album) return { results: [], meta: { changes: 0 } };
      album.status = 'revoked';
      album.share_token_hash = null;
      album.upload_token_hash = null;
      album.updated_at = updatedAt;
      album.revoked_at = revokedAt;
      return { results: [album], meta: { changes: 1 } };
    }
    if (normalized.startsWith("UPDATE albums SET cleanup_status = 'processing'")) {
      const lockUntilIso = params[0];
      const nowIso = params[1];
      const expCheckIso = params[2];
      const lockCheckIso = params[3];
      const candidates = [...albums.values()]
        .filter((a) =>
          a.status === 'published'
          && a.expires_at !== null
          && a.expires_at <= expCheckIso
          && (a.cleanup_lock_until === null || a.cleanup_lock_until <= lockCheckIso)
        )
        .sort((a, b) => a.expires_at.localeCompare(b.expires_at))
        .slice(0, 20);
      for (const a of candidates) {
        a.cleanup_status = 'processing';
        a.cleanup_lock_until = lockUntilIso;
        a.cleanup_attempts += 1;
        a.updated_at = nowIso;
      }
      return { results: candidates.map((c) => ({ ...c })), meta: { changes: candidates.length } };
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
        },
        _exec() {
          return runStatement(sql, bound);
        }
      };
      return stmt;
    },
    async batch(statements) {
      return statements.map((s) => s._exec());
    }
  };
}

function createAdminMockR2() {
  const objects = new Map();
  return {
    objects,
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

test('1-5. All 4 separate Admin access codes grant identical Full Admin access; invalid codes & logout work cleanly', async () => {
  const db = createAdminMockD1();
  const bucket = createAdminMockR2();
  const codes = ['IV-ADMIN-ALPHA-01', 'IV-ADMIN-BRAVO-02', 'IV-ADMIN-CHARLIE-03', 'IV-ADMIN-DELTA-04'];
  const env = {
    VAULT_DB: db,
    VAULT_BUCKET: bucket,
    ADMIN_CODE_HASH_1: await makePbkdf2Hash(codes[0]),
    ADMIN_CODE_HASH_2: await makePbkdf2Hash(codes[1]),
    ADMIN_CODE_HASH_3: await makePbkdf2Hash(codes[2]),
    ADMIN_CODE_HASH_4: await makePbkdf2Hash(codes[3])
  };

  // Invalid code rejected without revealing anything
  const badLogin = await callApi(
    adminLoginHandler,
    new Request('https://imagevault.pages.dev/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.200' },
      body: JSON.stringify({ code: 'WRONG-ACCESS-CODE' })
    }),
    env
  );
  assert.equal(badLogin.status, 401);
  assert.equal((await badLogin.json()).error.code, 'INVALID_ADMIN_CODE');

  // Each of the 4 codes creates a valid HttpOnly; Secure; SameSite=Strict session with identical Full Admin access
  for (let i = 0; i < codes.length; i++) {
    const loginRes = await callApi(
      adminLoginHandler,
      new Request('https://imagevault.pages.dev/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `203.0.113.${10 + i}` },
        body: JSON.stringify({ code: codes[i] })
      }),
      env
    );
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('Set-Cookie');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = extractCookiePair(setCookie);

    const sessionRes = await callApi(
      adminSessionHandler,
      new Request('https://imagevault.pages.dev/api/admin/session', {
        method: 'GET',
        headers: { Cookie: cookiePair }
      }),
      env
    );
    assert.equal(sessionRes.status, 200);
    assert.equal((await sessionRes.json()).data.authenticated, true);

    const overviewRes = await callApi(
      adminOverviewHandler,
      new Request('https://imagevault.pages.dev/api/admin/overview', {
        method: 'GET',
        headers: { Cookie: cookiePair }
      }),
      env
    );
    assert.equal(overviewRes.status, 200);
    const overviewText = await overviewRes.text();
    assert.equal(overviewText.includes('pbkdf2_sha256'), false);
    assert.equal(overviewText.includes(codes[i]), false);

    // Logout invalidates D1 session immediately
    const logoutRes = await callApi(
      adminLogoutHandler,
      new Request('https://imagevault.pages.dev/api/admin/logout', {
        method: 'POST',
        headers: { Cookie: cookiePair }
      }),
      env
    );
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('Set-Cookie'), /Max-Age=0/);

    // Reusing logged-out cookie fails with 401
    const afterLogoutRes = await callApi(
      adminOverviewHandler,
      new Request('https://imagevault.pages.dev/api/admin/overview', {
        method: 'GET',
        headers: { Cookie: cookiePair }
      }),
      env
    );
    assert.equal(afterLogoutRes.status, 401);
  }
});

test('3. Admin login enforces rate limiting before brute force succeeds', async () => {
  const db = createAdminMockD1();
  const bucket = createAdminMockR2();
  const env = {
    VAULT_DB: db,
    VAULT_BUCKET: bucket,
    ADMIN_CODE_HASH_1: await makePbkdf2Hash('IV-VALID-ADMIN-CODE')
  };

  for (let i = 0; i < 8; i++) {
    const res = await callApi(
      adminLoginHandler,
      new Request('https://imagevault.pages.dev/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
        body: JSON.stringify({ code: `guess-${i}` })
      }),
      env
    );
    assert.equal(res.status, 401);
  }

  const rateLimited = await callApi(
    adminLoginHandler,
    new Request('https://imagevault.pages.dev/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({ code: 'IV-VALID-ADMIN-CODE' })
    }),
    env
  );
  assert.equal(rateLimited.status, 429);
  assert.ok(rateLimited.headers.get('Retry-After'));
});

test('6 & 7. Unauthorized users and ordinary upload/share token holders cannot access Admin APIs', async () => {
  const db = createAdminMockD1();
  const bucket = createAdminMockR2();
  const env = { VAULT_DB: db, VAULT_BUCKET: bucket };

  // Create an ordinary anonymous album to obtain an uploadToken
  const createRes = await callApi(
    createAlbumHandler,
    new Request('https://imagevault.pages.dev/api/albums', { method: 'POST' }),
    env
  );
  const { uploadToken } = (await createRes.json()).data;

  const adminRequests = [
    () => callApi(adminOverviewHandler, new Request('https://imagevault.pages.dev/api/admin/overview', {
      method: 'GET',
      headers: { Authorization: `Bearer ${uploadToken}`, Cookie: 'iv_admin=forged_invalid_token_0123456789abcdef_0123' }
    }), env),
    () => callApi(adminAlbumsHandler, new Request('https://imagevault.pages.dev/api/admin/albums', { method: 'GET' }), env),
    () => callApi(adminAlbumRevokeHandler, new Request('https://imagevault.pages.dev/api/admin/albums/alb_1/revoke', { method: 'POST' }), env, { albumId: 'alb_1' }),
    () => callApi(adminAlbumDeleteHandler, new Request('https://imagevault.pages.dev/api/admin/albums/alb_1', { method: 'DELETE' }), env, { albumId: 'alb_1' }),
    () => callApi(adminImagesHandler, new Request('https://imagevault.pages.dev/api/admin/images', { method: 'GET' }), env),
    () => callApi(adminImageItemHandler, new Request('https://imagevault.pages.dev/api/admin/images/img_1', { method: 'DELETE' }), env, { imageId: 'img_1' }),
    () => callApi(adminCleanupHandler, new Request('https://imagevault.pages.dev/api/admin/cleanup', { method: 'POST' }), env)
  ];

  for (const runReq of adminRequests) {
    const res = await runReq();
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'ADMIN_UNAUTHORIZED');
  }
});

test('8-13. Server-enforced 100 MB hourly limit, rollover capacity recovery, 1h expiration & Admin management', async () => {
  const db = createAdminMockD1();
  const bucket = createAdminMockR2();
  const env = {
    VAULT_DB: db,
    VAULT_BUCKET: bucket,
    ADMIN_CODE_HASH_1: await makePbkdf2Hash('IV-ADMIN-MASTER-KEY')
  };

  const realDateNow = Date.now;
  let fakeNowMs = Date.UTC(2026, 11, 11, 14, 0, 0);
  Date.now = () => fakeNowMs;

  try {
    const clientIp = '203.0.113.88';

    // 1. Initial usage is 0 / 100 MB
    const u0 = await callApi(usageHandler, new Request('https://imagevault.pages.dev/api/usage', {
      method: 'GET',
      headers: { 'CF-Connecting-IP': clientIp }
    }), env);
    assert.equal(u0.status, 200);
    const u0Data = (await u0.json()).data.usage;
    assert.equal(u0Data.usedBytes, 0);
    assert.equal(u0Data.limitBytes, HOURLY_UPLOAD_LIMIT_BYTES);

    // 2. Create album & upload four 24 MiB images (= 96 MiB total, leaving 4 MiB)
    const createRes = await callApi(createAlbumHandler, new Request('https://imagevault.pages.dev/api/albums', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': clientIp }
    }), env);
    const { album, uploadToken } = (await createRes.json()).data;

    const chunk24MiB = makePngBytes(24 * 1024 * 1024);
    for (let i = 0; i < 4; i++) {
      const upRes = await callApi(uploadHandler, new Request(`https://imagevault.pages.dev/api/albums/${album.id}/images`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${uploadToken}`,
          'Content-Type': 'image/png',
          'X-Image-Filename': `part_${i}.png`,
          'CF-Connecting-IP': clientIp
        },
        body: chunk24MiB
      }), env, { albumId: album.id });
      assert.equal(upRes.status, 201);
    }

    // 3. Attempting another 5 MiB upload (96 + 5 = 101 MiB > 100 MiB) must fail 413 HOURLY_QUOTA_EXCEEDED
    const chunk5MiB = makePngBytes(5 * 1024 * 1024);
    const overQuotaRes = await callApi(uploadHandler, new Request(`https://imagevault.pages.dev/api/albums/${album.id}/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${uploadToken}`,
        'Content-Type': 'image/png',
        'X-Image-Filename': 'over.png',
        'CF-Connecting-IP': clientIp
      },
      body: chunk5MiB
    }), env, { albumId: album.id });
    assert.equal(overQuotaRes.status, 413);
    assert.equal((await overQuotaRes.json()).error.code, 'HOURLY_QUOTA_EXCEEDED');

    // 4. Publish album -> 1h expiration starts at publish time
    const pubRes = await callApi(publishHandler, new Request(`https://imagevault.pages.dev/api/albums/${album.id}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uploadToken}`, 'CF-Connecting-IP': clientIp }
    }), env, { albumId: album.id });
    assert.equal(pubRes.status, 200);
    const { sharePath } = (await pubRes.json()).data;
    const shareToken = sharePath.replace('/a/', '');

    // Before 1h passes, share link works
    const shareOk = await sharePageHandler({
      request: new Request(`https://imagevault.pages.dev/a/${shareToken}`, { method: 'GET' }),
      env,
      params: { shareToken }
    });
    assert.equal(shareOk.status, 200);

    // 5. Advance clock by 61 minutes -> expired images blocked immediately (410) & hourly allowance resets to 100 MB
    fakeNowMs += 61 * 60 * 1000;

    const shareExpired = await sharePageHandler({
      request: new Request(`https://imagevault.pages.dev/a/${shareToken}`, { method: 'GET' }),
      env,
      params: { shareToken }
    });
    assert.equal(shareExpired.status, 410);

    const firstImgId = [...db.images.keys()][0];
    const mediaExpired = await mediaHandler({
      request: new Request(`https://imagevault.pages.dev/media/${shareToken}/${firstImgId}`, { method: 'GET' }),
      env,
      params: { shareToken, imageId: firstImgId }
    });
    assert.equal(mediaExpired.status, 410);

    const uAfter = await callApi(usageHandler, new Request('https://imagevault.pages.dev/api/usage', {
      method: 'GET',
      headers: { 'CF-Connecting-IP': clientIp }
    }), env);
    assert.equal((await uAfter.json()).data.usage.remainingBytes, HOURLY_UPLOAD_LIMIT_BYTES);

    // 6. Admin login -> inspect albums/images -> stream private image -> run authorized cleanup
    const loginRes = await callApi(adminLoginHandler, new Request('https://imagevault.pages.dev/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.99' },
      body: JSON.stringify({ code: 'IV-ADMIN-MASTER-KEY' })
    }), env);
    const adminCookie = extractCookiePair(loginRes.headers.get('Set-Cookie'));

    const adminAlbumsRes = await callApi(adminAlbumsHandler, new Request('https://imagevault.pages.dev/api/admin/albums', {
      method: 'GET',
      headers: { Cookie: adminCookie }
    }), env);
    assert.equal(adminAlbumsRes.status, 200);
    const adminAlbums = (await adminAlbumsRes.json()).data.albums;
    assert.equal(adminAlbums.length, 1);
    assert.equal(adminAlbums[0].isExpired, true);

    const adminImgStream = await callApi(adminImageItemHandler, new Request(`https://imagevault.pages.dev/api/admin/images/${firstImgId}`, {
      method: 'GET',
      headers: { Cookie: adminCookie }
    }), env, { imageId: firstImgId });
    assert.equal(adminImgStream.status, 200);
    assert.equal(adminImgStream.headers.get('Content-Type'), 'image/png');

    // Authorized cleanup removes expired album, R2 objects, and expired usage rows
    const cleanupRes = await callApi(adminCleanupHandler, new Request('https://imagevault.pages.dev/api/admin/cleanup', {
      method: 'POST',
      headers: { Cookie: adminCookie }
    }), env);
    assert.equal(cleanupRes.status, 200);
    const cleanupBody = (await cleanupRes.json()).data;
    assert.equal(cleanupBody.deletedAlbums, 1);
    assert.equal(cleanupBody.deletedObjects, 4);
    assert.equal(db.albums.size, 0);
    assert.equal(db.images.size, 0);
    assert.equal(bucket.objects.size, 0);
  } finally {
    Date.now = realDateNow;
  }
});

test('13b. Admin can delete individual image and revoke/delete album; Cleanup Worker prunes expired sessions', async () => {
  const db = createAdminMockD1();
  const bucket = createAdminMockR2();
  const env = {
    VAULT_DB: db,
    VAULT_BUCKET: bucket,
    ADMIN_CODE_HASH_1: await makePbkdf2Hash('IV-ADMIN-CODE-TEST')
  };

  const loginRes = await callApi(adminLoginHandler, new Request('https://imagevault.pages.dev/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'IV-ADMIN-CODE-TEST' })
  }), env);
  const adminCookie = extractCookiePair(loginRes.headers.get('Set-Cookie'));

  const createRes = await callApi(createAlbumHandler, new Request('https://imagevault.pages.dev/api/albums', { method: 'POST' }), env);
  const { album, uploadToken } = (await createRes.json()).data;

  for (let i = 0; i < 2; i++) {
    await callApi(uploadHandler, new Request(`https://imagevault.pages.dev/api/albums/${album.id}/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'image/png', 'X-Image-Filename': `a_${i}.png` },
      body: PNG_SIG
    }), env, { albumId: album.id });
  }
  await callApi(publishHandler, new Request(`https://imagevault.pages.dev/api/albums/${album.id}/publish`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${uploadToken}` }
  }), env, { albumId: album.id });

  const imgIds = [...db.images.keys()];
  const delImgRes = await callApi(adminImageItemHandler, new Request(`https://imagevault.pages.dev/api/admin/images/${imgIds[0]}`, {
    method: 'DELETE',
    headers: { Cookie: adminCookie }
  }), env, { imageId: imgIds[0] });
  assert.equal(delImgRes.status, 200);
  assert.equal(db.images.size, 1);
  assert.equal(bucket.objects.size, 1);

  const revokeRes = await callApi(adminAlbumRevokeHandler, new Request(`https://imagevault.pages.dev/api/admin/albums/${album.id}/revoke`, {
    method: 'POST',
    headers: { Cookie: adminCookie }
  }), env, { albumId: album.id });
  assert.equal(revokeRes.status, 200);
  assert.equal(db.albums.get(album.id).status, 'revoked');

  const delAlbRes = await callApi(adminAlbumDeleteHandler, new Request(`https://imagevault.pages.dev/api/admin/albums/${album.id}`, {
    method: 'DELETE',
    headers: { Cookie: adminCookie }
  }), env, { albumId: album.id });
  assert.equal(delAlbRes.status, 200);
  assert.equal(db.albums.size, 0);
  assert.equal(db.images.size, 0);
  assert.equal(bucket.objects.size, 0);

  // Cleanup Worker prunes expired admin sessions cleanly
  await runCleanupBatch(env, { nowMs: Date.now() + 24 * 60 * 60 * 1000 });
  assert.equal(db.adminSessions.size, 0);
});
