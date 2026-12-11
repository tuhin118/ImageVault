import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequest as apiMiddleware } from '../functions/api/_middleware.js';
import { onRequest as uploadHandler } from '../functions/api/albums/[albumId]/images.js';
import { hashTokenSha256 } from '../functions/api/_lib/auth.js';
import { MAX_UPLOAD_BYTES } from '../functions/api/_lib/upload.js';

const DRAFT_TOKEN = 'draft_upload_token_0123456789abcdef_0123456789';
const OTHER_ALBUM_TOKEN = 'other_upload_token_0123456789abcdef_0123456789';
const EXPIRED_TOKEN = 'expired_upload_token_0123456789abc_0123456789';

const ANIMATED_GIF_2FRAME_FIXTURE = new Uint8Array([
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

const SIGNATURES = {
  'image/jpeg': new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]),
  'image/png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
  'image/webp': new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
  'image/gif': ANIMATED_GIF_2FRAME_FIXTURE,
  'image/avif': new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
    0x6d, 0x69, 0x66, 0x31, 0x61, 0x76, 0x69, 0x66
  ])
};

function countGifFrames(bytes) {
  let gceCount = 0;
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 0x04) {
      gceCount++;
    }
  }
  return gceCount;
}

function createMockD1(initialAlbums = []) {
  const albums = new Map(initialAlbums.map((a) => [a.id, { ...a }]));
  const images = new Map();
  const rateLimits = new Map();
  const usageEvents = new Map();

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

    if (normalized.startsWith('SELECT id, owner_id, upload_token_hash')) {
      const row = albums.get(params[0]) || null;
      return { results: row ? [row] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith('SELECT COUNT(*) AS image_count')) {
      const albumId = params[0];
      const albumImgs = [...images.values()].filter((img) => img.album_id === albumId);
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

      const existingPos = albumImgs.map((img) => img.position);
      const position = existingPos.length > 0 ? Math.max(...existingPos) + 1 : 0;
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

    throw new Error(`Unsupported mock SQL: ${normalized}`);
  }

  return {
    albums,
    images,
    usageEvents,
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

function createMockR2() {
  const objects = new Map();
  let putCalls = 0;
  let deleteCalls = 0;

  return {
    objects,
    get putCalls() { return putCalls; },
    get deleteCalls() { return deleteCalls; },
    async put(key, body, options = {}) {
      putCalls++;
      const bytes = body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array(body);
      const entry = {
        key,
        bytes,
        size: bytes.byteLength,
        etag: `etag-${key}`,
        httpMetadata: { contentType: options?.httpMetadata?.contentType || null },
        uploaded: '2026-12-10T07:00:00.000Z'
      };
      objects.set(key, entry);
      return entry;
    },
    async get(key) {
      return objects.get(key) || null;
    },
    async head(key) {
      return objects.get(key) || null;
    },
    async delete(key) {
      deleteCalls++;
      objects.delete(key);
    }
  };
}

function runUpload(request, { albumId = 'alb_draft', env = {} } = {}) {
  const context = {
    request,
    env,
    params: { albumId },
    data: {},
    next: () => uploadHandler(context)
  };
  return apiMiddleware(context);
}

async function baseAlbums() {
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  return [
    {
      id: 'alb_draft',
      owner_id: null,
      upload_token_hash: await hashTokenSha256(DRAFT_TOKEN),
      upload_token_expires_at: futureIso,
      share_token_hash: null,
      status: 'draft',
      created_at: '2026-12-10T06:00:00.000Z',
      updated_at: '2026-12-10T06:00:00.000Z',
      published_at: null,
      expires_at: null,
      revoked_at: null
    },
    {
      id: 'alb_published',
      owner_id: null,
      upload_token_hash: await hashTokenSha256(DRAFT_TOKEN),
      upload_token_expires_at: futureIso,
      share_token_hash: 'share_hash_123',
      status: 'published',
      created_at: '2026-12-10T06:00:00.000Z',
      updated_at: '2026-12-10T06:00:00.000Z',
      published_at: '2026-12-10T06:01:00.000Z',
      expires_at: '2026-12-10T07:01:00.000Z',
      revoked_at: null
    },
    {
      id: 'alb_revoked',
      owner_id: null,
      upload_token_hash: await hashTokenSha256(DRAFT_TOKEN),
      upload_token_expires_at: futureIso,
      share_token_hash: null,
      status: 'revoked',
      created_at: '2026-12-10T06:00:00.000Z',
      updated_at: '2026-12-10T06:00:00.000Z',
      published_at: null,
      expires_at: null,
      revoked_at: '2026-12-10T06:02:00.000Z'
    },
    {
      id: 'alb_expired_token',
      owner_id: null,
      upload_token_hash: await hashTokenSha256(EXPIRED_TOKEN),
      upload_token_expires_at: pastIso,
      share_token_hash: null,
      status: 'draft',
      created_at: '2026-12-10T04:00:00.000Z',
      updated_at: '2026-12-10T04:00:00.000Z',
      published_at: null,
      expires_at: null,
      revoked_at: null
    },
    {
      id: 'alb_other',
      owner_id: null,
      upload_token_hash: await hashTokenSha256(OTHER_ALBUM_TOKEN),
      upload_token_expires_at: futureIso,
      share_token_hash: null,
      status: 'draft',
      created_at: '2026-12-10T06:00:00.000Z',
      updated_at: '2026-12-10T06:00:00.000Z',
      published_at: null,
      expires_at: null,
      revoked_at: null
    }
  ];
}

test('1. Missing or invalid Bearer token returns 401 before DB/R2 writes', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  const makeReq = (headers = {}) => new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'photo.jpg',
      ...headers
    },
    body: SIGNATURES['image/jpeg']
  });

  for (const hdr of [
    {},
    { Authorization: 'Basic abc' },
    { Authorization: 'Bearer short' },
    { Authorization: `Bearer ${OTHER_ALBUM_TOKEN}` }
  ]) {
    const res = await runUpload(makeReq(hdr), { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'UNAUTHENTICATED');
  }

  assert.equal(bucket.putCalls, 0);
  assert.equal(db.images.size, 0);
});

test('2. Client-supplied ownerId or token query parameters cannot bypass token authorization', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  const spoofHeaderReq = new Request('https://imagevault.pages.dev/api/albums/alb_other/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'photo.jpg',
      'X-Owner-Id': 'owner_a',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: SIGNATURES['image/jpeg']
  });
  const res1 = await runUpload(spoofHeaderReq, {
    albumId: 'alb_other',
    env: { VAULT_DB: db, VAULT_BUCKET: bucket }
  });
  assert.equal(res1.status, 401);

  const queryTokenReq = new Request(`https://imagevault.pages.dev/api/albums/alb_draft/images?token=${DRAFT_TOKEN}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'photo.jpg',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: SIGNATURES['image/jpeg']
  });
  const res2 = await runUpload(queryTokenReq, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
  assert.equal(res2.status, 400);
  assert.equal(bucket.putCalls, 0);
});

test('3. Missing D1 or R2 binding returns 503 safely', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  const makeReq = () => new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'photo.jpg',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: SIGNATURES['image/jpeg']
  });

  const missingDbRes = await runUpload(makeReq(), { env: { VAULT_BUCKET: bucket } });
  assert.equal(missingDbRes.status, 503);
  assert.equal((await missingDbRes.json()).error.code, 'DATABASE_UNAVAILABLE');

  const missingR2Res = await runUpload(makeReq(), { env: { VAULT_DB: db } });
  assert.equal(missingR2Res.status, 503);
  assert.equal((await missingR2Res.json()).error.code, 'STORAGE_UNAVAILABLE');
});

test('4 & 5. Nonexistent album returns 401 (no existence leak) and expired upload token returns 401', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  const missingReq = new Request('https://imagevault.pages.dev/api/albums/alb_nonexistent/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'photo.jpg',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: SIGNATURES['image/jpeg']
  });
  const missingRes = await runUpload(missingReq, {
    albumId: 'alb_nonexistent',
    env: { VAULT_DB: db, VAULT_BUCKET: bucket }
  });
  assert.equal(missingRes.status, 401);

  const expiredReq = new Request('https://imagevault.pages.dev/api/albums/alb_expired_token/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'photo.jpg',
      Authorization: `Bearer ${EXPIRED_TOKEN}`
    },
    body: SIGNATURES['image/jpeg']
  });
  const expiredRes = await runUpload(expiredReq, {
    albumId: 'alb_expired_token',
    env: { VAULT_DB: db, VAULT_BUCKET: bucket }
  });
  assert.equal(expiredRes.status, 401);
  assert.equal((await expiredRes.json()).error.code, 'UPLOAD_TOKEN_EXPIRED');
  assert.equal(bucket.putCalls, 0);
});

test('6. Published and revoked albums reject uploads with 409 ALBUM_NOT_EDITABLE', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  for (const albumId of ['alb_published', 'alb_revoked']) {
    const req = new Request(`https://imagevault.pages.dev/api/albums/${albumId}/images`, {
      method: 'POST',
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Image-Filename': 'photo.jpg',
        Authorization: `Bearer ${DRAFT_TOKEN}`
      },
      body: SIGNATURES['image/jpeg']
    });
    const res = await runUpload(req, { albumId, env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'ALBUM_NOT_EDITABLE');
  }
  assert.equal(bucket.putCalls, 0);
});

test('7 & 8. Valid draft album accepts sequential uploads for all 5 allowed MIME signatures', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();
  const mimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'];

  for (let i = 0; i < mimes.length; i++) {
    const mime = mimes[i];
    const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
      method: 'POST',
      headers: {
        'Content-Type': mime,
        'X-Image-Filename': `image_${i}.bin`,
        Authorization: `Bearer ${DRAFT_TOKEN}`
      },
      body: SIGNATURES[mime]
    });

    const res = await runUpload(req, { albumId: 'alb_draft', env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('Cache-Control'), 'no-store, no-cache, must-revalidate');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.image.position, i);
    assert.equal(body.data.image.contentType, mime);
    assert.equal(body.data.image.sizeBytes, SIGNATURES[mime].byteLength);
  }

  assert.equal(db.images.size, 5);
  assert.equal(bucket.objects.size, 5);
});

test('9. MIME and binary signature mismatch cancels stream and rejects with 415', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();
  let streamCancelled = false;

  const spoofStream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    },
    cancel() {
      streamCancelled = true;
    }
  });

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-Image-Filename': 'fake.png',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: spoofStream,
    duplex: 'half'
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
  assert.equal(res.status, 415);
  assert.equal(streamCancelled, true);
  assert.equal(bucket.putCalls, 0);
  assert.equal(db.images.size, 0);
});

test('10. Empty body is rejected with 400 INVALID_OBJECT_BODY', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'empty.jpg',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: new Uint8Array(0)
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_OBJECT_BODY');
  assert.equal(bucket.putCalls, 0);
});

test('11, 12 & 13. Oversized stream (>25 MiB) without or with false Content-Length cancels stream with 413', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  async function testOversizedStream(withFalseHeader) {
    let bytesEnqueued = 0;
    let chunksEnqueued = 0;
    let streamCancelled = false;
    const chunkSize = 5 * 1024 * 1024;

    const bigStream = new ReadableStream(
      {
        pull(controller) {
          if (streamCancelled) return;
          if (chunksEnqueued >= 100) {
            controller.error(new Error('Stream was not cancelled after exceeding 25 MiB limit.'));
            return;
          }
          const chunk = new Uint8Array(chunkSize);
          if (chunksEnqueued === 0) {
            chunk.set(SIGNATURES['image/png'], 0);
          }
          chunksEnqueued++;
          bytesEnqueued += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          streamCancelled = true;
        }
      },
      new CountQueuingStrategy({ highWaterMark: 0 })
    );

    const headers = {
      'Content-Type': 'image/png',
      'X-Image-Filename': 'bomb.png',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    };
    if (withFalseHeader) {
      headers['Content-Length'] = '128';
    }

    const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
      method: 'POST',
      headers,
      body: bigStream,
      duplex: 'half'
    });

    const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(streamCancelled, true);
    assert.ok(bytesEnqueued > MAX_UPLOAD_BYTES);
  }

  await testOversizedStream(false);
  await testOversizedStream(true);
  assert.equal(bucket.putCalls, 0);
  assert.equal(db.images.size, 0);
});

test('13b. Multi-chunk valid upload without Content-Length preserves exact bytes via bounded buffer', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  const totalPayloadSize = 150 * 1024;
  const fullExpected = new Uint8Array(totalPayloadSize);
  fullExpected.set(SIGNATURES['image/png'], 0);
  for (let i = SIGNATURES['image/png'].length; i < totalPayloadSize; i++) {
    fullExpected[i] = i % 251;
  }

  let offset = 0;
  const chunkedStream = new ReadableStream({
    pull(controller) {
      if (offset >= totalPayloadSize) {
        controller.close();
        return;
      }
      const nextEnd = Math.min(totalPayloadSize, offset + 24 * 1024);
      controller.enqueue(fullExpected.subarray(offset, nextEnd));
      offset = nextEnd;
    }
  });

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-Image-Filename': 'chunked.png',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: chunkedStream,
    duplex: 'half'
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
  assert.equal(res.status, 201);
  const storedEntry = [...bucket.objects.values()][0];
  assert.equal(storedEntry.size, totalPayloadSize);
  assert.deepEqual(storedEntry.bytes, fullExpected);
});

test('14. D1 insert failure triggers R2 cleanup, rolls back hourly usage, and masks internal DB error', async () => {
  const baseDb = createMockD1(await baseAlbums());
  const db = {
    ...baseDb,
    prepare(sql) {
      if (sql.includes('INSERT INTO album_images')) {
        return {
          bind() {
            return {
              async first() {
                throw new Error('SQLITE_IOERR: /private/d1/secret_path');
              }
            };
          }
        };
      }
      return baseDb.prepare(sql);
    }
  };
  const bucket = createMockR2();

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'rollback.jpg',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: SIGNATURES['image/jpeg']
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
  assert.equal(res.status, 500);
  const raw = await res.text();
  assert.equal(raw.includes('SQLITE_IOERR'), false);
  assert.equal(raw.includes('secret_path'), false);
  assert.equal(bucket.putCalls, 1);
  assert.equal(bucket.deleteCalls, 1);
  assert.equal(bucket.objects.size, 0);
  assert.equal(baseDb.usageEvents.size, 0);
});

test('14b. D1 failure followed by R2 cleanup failure returns safe error and minimal safe operational log', async () => {
  const baseDb = createMockD1(await baseAlbums());
  const db = {
    ...baseDb,
    prepare(sql) {
      if (sql.includes('INSERT INTO album_images')) {
        return {
          bind() {
            return {
              async first() {
                throw new Error('SQLITE_ABORT: /internal/d1/secret_db_node_xyz');
              }
            };
          }
        };
      }
      return baseDb.prepare(sql);
    }
  };

  const baseBucket = createMockR2();
  const bucket = {
    ...baseBucket,
    async put(key, body, options) {
      return baseBucket.put(key, body, options);
    },
    async delete() {
      throw new Error('R2_DELETE_INTERNAL: secret_bucket_token_abc /internal/r2/path');
    }
  };

  const loggedCalls = [];
  const originalConsoleError = console.error;
  console.error = (...args) => loggedCalls.push(args);

  try {
    const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Image-Filename': 'cleanup_fail.jpg',
        Authorization: `Bearer ${DRAFT_TOKEN}`
      },
      body: SIGNATURES['image/jpeg']
    });

    const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
    assert.equal(res.status, 500);

    const rawBody = await res.text();
    const parsed = JSON.parse(rawBody);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, 'DATABASE_ERROR');
    assert.equal(parsed.error.message, 'Database operation failed.');

    for (const forbidden of ['SQLITE_ABORT', 'secret_db_node_xyz', 'R2_DELETE_INTERNAL', 'secret_bucket_token_abc', '/internal/']) {
      assert.equal(rawBody.includes(forbidden), false);
    }

    const cleanupLog = loggedCalls.find((entry) => entry[0] === 'R2 rollback cleanup failed');
    assert.ok(cleanupLog);
    assert.deepEqual(Object.keys(cleanupLog[1]).sort(), ['errorName', 'requestId']);
    const serializedLogs = JSON.stringify(loggedCalls);
    for (const forbidden of ['secret_bucket_token_abc', 'secret_db_node_xyz', 'albums/alb_draft/', DRAFT_TOKEN]) {
      assert.equal(serializedLogs.includes(forbidden), false);
    }
  } finally {
    console.error = originalConsoleError;
  }
});

test('15. R2 storage failure prevents any D1 image metadata insert and rolls back usage reservation', async () => {
  const db = createMockD1(await baseAlbums());
  const failingBucket = {
    async put() { throw new Error('R2_INTERNAL: secret_bucket_node'); },
    async get() { return null; },
    async head() { return null; },
    async delete() {}
  };

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'r2fail.jpg',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: SIGNATURES['image/jpeg']
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: failingBucket } });
  assert.equal(res.status, 500);
  const raw = await res.text();
  assert.equal(raw.includes('R2_INTERNAL'), false);
  assert.equal(raw.includes('secret_bucket_node'), false);
  assert.equal(db.images.size, 0);
  assert.equal(db.usageEvents.size, 0);
});

test('16. Multi-frame animated GIF89a fixture preserves all frames and exact bytes in R2', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();

  assert.equal(countGifFrames(ANIMATED_GIF_2FRAME_FIXTURE), 2);
  assert.equal(new TextDecoder().decode(ANIMATED_GIF_2FRAME_FIXTURE.subarray(22, 33)), 'NETSCAPE2.0');

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/gif',
      'X-Image-Filename': 'animated_2frame.gif',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: ANIMATED_GIF_2FRAME_FIXTURE
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
  assert.equal(res.status, 201);

  const storedEntry = [...bucket.objects.values()][0];
  assert.equal(storedEntry.httpMetadata.contentType, 'image/gif');
  assert.equal(storedEntry.size, ANIMATED_GIF_2FRAME_FIXTURE.byteLength);
  assert.equal(countGifFrames(storedEntry.bytes), 2);
  assert.deepEqual(storedEntry.bytes, ANIMATED_GIF_2FRAME_FIXTURE);
});

test('17. CORS preflight and POST behavior enforce configured origin allowlist', async () => {
  const db = createMockD1(await baseAlbums());
  const bucket = createMockR2();
  const env = {
    VAULT_DB: db,
    VAULT_BUCKET: bucket,
    ALLOWED_ORIGIN: 'https://app.imagevault.test'
  };

  const preflight = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.imagevault.test' }
  });
  const preflightRes = await runUpload(preflight, { env });
  assert.equal(preflightRes.status, 204);
  assert.equal(preflightRes.headers.get('Access-Control-Allow-Origin'), 'https://app.imagevault.test');
  assert.match(preflightRes.headers.get('Access-Control-Allow-Methods'), /POST/);
  assert.match(preflightRes.headers.get('Access-Control-Allow-Headers'), /Authorization/);

  const disallowed = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      Origin: 'https://evil.example',
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'a.jpg',
      Authorization: `Bearer ${DRAFT_TOKEN}`
    },
    body: SIGNATURES['image/jpeg']
  });
  const disallowedRes = await runUpload(disallowed, { env });
  assert.equal(disallowedRes.status, 403);
  assert.equal(disallowedRes.headers.get('Access-Control-Allow-Origin'), null);
});
