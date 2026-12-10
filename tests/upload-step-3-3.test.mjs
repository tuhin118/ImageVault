import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequest as apiMiddleware } from '../functions/api/_middleware.js';
import { onRequest as uploadHandler } from '../functions/api/albums/[albumId]/images.js';
import { MAX_UPLOAD_BYTES } from '../functions/api/_lib/upload.js';

// Self-created valid 2-frame animated GIF89a fixture (2x2 px, #000000 and #00FF88, NETSCAPE2.0 loop)
const ANIMATED_GIF_2FRAME_FIXTURE = new Uint8Array([
  // Header: GIF89a
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  // Logical Screen Descriptor: 2x2, GCT flag=1 (2 colors)
  0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
  // Global Color Table: color 0 (#000000), color 1 (#00FF88)
  0x00, 0x00, 0x00, 0x00, 0xff, 0x88,
  // Netscape 2.0 Application Extension (infinite loop)
  0x21, 0xff, 0x0b,
  0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
  0x03, 0x01, 0x00, 0x00, 0x00,
  // Frame 1: Graphic Control Extension (100ms delay) + Image Descriptor + LZW data (4x color 0)
  0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
  0x02, 0x02, 0x84, 0x51, 0x00,
  // Frame 2: Graphic Control Extension (100ms delay) + Image Descriptor + LZW data (4x color 1)
  0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
  0x02, 0x02, 0x8c, 0x53, 0x00,
  // GIF Trailer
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

  function runStatement(sql, params) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('SELECT id, owner_id, share_token_hash, status') && normalized.includes('WHERE id = ?')) {
      const row = albums.get(params[0]) || null;
      return { results: row ? [row] : [], meta: { changes: 0 } };
    }

    if (normalized.startsWith('INSERT INTO album_images') && normalized.includes("WHERE id = ? AND owner_id = ? AND status = 'draft'")) {
      const [id, albumId, , r2Key, originalFilename, contentType, sizeBytes, createdAt, checkAlbumId, checkOwnerId] = params;
      const album = albums.get(checkAlbumId);
      if (!album || album.owner_id !== checkOwnerId || album.status !== 'draft') {
        return { results: [], meta: { changes: 0 } };
      }

      const existingPos = [...images.values()]
        .filter((img) => img.album_id === albumId)
        .map((img) => img.position);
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
      const bytes = body instanceof Uint8Array
        ? new Uint8Array(body)
        : new Uint8Array(body);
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

function runUpload(request, { albumId = 'alb_draft', env = {}, auth = null } = {}) {
  const context = {
    request,
    env,
    params: { albumId },
    data: auth !== null && auth !== undefined ? { auth } : {},
    next: () => uploadHandler(context)
  };
  return apiMiddleware(context);
}

function baseAlbums() {
  return [
    {
      id: 'alb_draft',
      owner_id: 'owner_a',
      share_token_hash: null,
      status: 'draft',
      created_at: '2026-12-10T06:00:00.000Z',
      updated_at: '2026-12-10T06:00:00.000Z',
      published_at: null,
      revoked_at: null
    },
    {
      id: 'alb_published',
      owner_id: 'owner_a',
      share_token_hash: 'hash_123',
      status: 'published',
      created_at: '2026-12-10T06:00:00.000Z',
      updated_at: '2026-12-10T06:00:00.000Z',
      published_at: '2026-12-10T06:01:00.000Z',
      revoked_at: null
    },
    {
      id: 'alb_revoked',
      owner_id: 'owner_a',
      share_token_hash: null,
      status: 'revoked',
      created_at: '2026-12-10T06:00:00.000Z',
      updated_at: '2026-12-10T06:00:00.000Z',
      published_at: null,
      revoked_at: '2026-12-10T06:02:00.000Z'
    },
    {
      id: 'alb_other_owner',
      owner_id: 'owner_b',
      share_token_hash: null,
      status: 'draft',
      created_at: '2026-12-10T06:00:00.000Z',
      updated_at: '2026-12-10T06:00:00.000Z',
      published_at: null,
      revoked_at: null
    }
  ];
}

test('1. Unauthenticated and invalid auth context requests fail closed with 401 before DB/R2', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();

  const makeReq = () => new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'photo.jpg',
      'Authorization': 'Bearer fake-token',
      'Cookie': 'session=fake-cookie'
    },
    body: SIGNATURES['image/jpeg']
  });

  for (const badAuth of [null, {}, { ownerId: '' }, { ownerId: '../admin' }, { ownerId: 123 }]) {
    const res = await runUpload(makeReq(), { env: { VAULT_DB: db, VAULT_BUCKET: bucket }, auth: badAuth });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error.code, 'UNAUTHENTICATED');
  }

  assert.equal(bucket.putCalls, 0);
  assert.equal(db.images.size, 0);
});

test('2. Client-supplied ownerId cannot bypass authentication or authorization', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();

  const spoofHeaderReq = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'photo.jpg',
      'X-Owner-Id': 'owner_a'
    },
    body: SIGNATURES['image/jpeg']
  });
  const res1 = await runUpload(spoofHeaderReq, { env: { VAULT_DB: db, VAULT_BUCKET: bucket } });
  assert.equal(res1.status, 401);

  const spoofQueryReq = new Request('https://imagevault.pages.dev/api/albums/alb_other_owner/images?ownerId=owner_b', {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', 'X-Image-Filename': 'photo.jpg' },
    body: SIGNATURES['image/jpeg']
  });
  const res2 = await runUpload(spoofQueryReq, {
    albumId: 'alb_other_owner',
    env: { VAULT_DB: db, VAULT_BUCKET: bucket },
    auth: { ownerId: 'owner_a' }
  });
  assert.equal(res2.status, 400);
  assert.equal(bucket.putCalls, 0);
});

test('3. Missing D1 or R2 binding returns 503 safely', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();

  const makeReq = () => new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', 'X-Image-Filename': 'photo.jpg' },
    body: SIGNATURES['image/jpeg']
  });

  const missingDbRes = await runUpload(makeReq(), { env: { VAULT_BUCKET: bucket }, auth: { ownerId: 'owner_a' } });
  assert.equal(missingDbRes.status, 503);
  assert.equal((await missingDbRes.json()).error.code, 'DATABASE_UNAVAILABLE');

  const missingR2Res = await runUpload(makeReq(), { env: { VAULT_DB: db }, auth: { ownerId: 'owner_a' } });
  assert.equal(missingR2Res.status, 503);
  assert.equal((await missingR2Res.json()).error.code, 'STORAGE_UNAVAILABLE');
});

test('4 & 5. Missing album and wrong-owner album return identical non-leaking 404 ALBUM_NOT_FOUND', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();

  const makeReq = (id) => new Request(`https://imagevault.pages.dev/api/albums/${id}/images`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', 'X-Image-Filename': 'photo.jpg' },
    body: SIGNATURES['image/jpeg']
  });

  const missingRes = await runUpload(makeReq('alb_nonexistent'), {
    albumId: 'alb_nonexistent',
    env: { VAULT_DB: db, VAULT_BUCKET: bucket },
    auth: { ownerId: 'owner_a' }
  });
  const wrongOwnerRes = await runUpload(makeReq('alb_other_owner'), {
    albumId: 'alb_other_owner',
    env: { VAULT_DB: db, VAULT_BUCKET: bucket },
    auth: { ownerId: 'owner_a' }
  });

  assert.equal(missingRes.status, 404);
  assert.equal(wrongOwnerRes.status, 404);

  const b1 = await missingRes.json();
  const b2 = await wrongOwnerRes.json();
  assert.equal(b1.error.code, 'ALBUM_NOT_FOUND');
  assert.equal(b2.error.code, 'ALBUM_NOT_FOUND');
  assert.equal(b1.error.message, b2.error.message);
  assert.equal(bucket.putCalls, 0);
});

test('6. Published and revoked albums reject uploads with 409 ALBUM_NOT_EDITABLE', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();

  for (const albumId of ['alb_published', 'alb_revoked']) {
    const req = new Request(`https://imagevault.pages.dev/api/albums/${albumId}/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', 'X-Image-Filename': 'photo.jpg' },
      body: SIGNATURES['image/jpeg']
    });
    const res = await runUpload(req, {
      albumId,
      env: { VAULT_DB: db, VAULT_BUCKET: bucket },
      auth: { ownerId: 'owner_a' }
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'ALBUM_NOT_EDITABLE');
  }
  assert.equal(bucket.putCalls, 0);
});

test('7 & 8. Valid draft album accepts sequential uploads for all 5 allowed MIME signatures', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();
  const mimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'];

  for (let i = 0; i < mimes.length; i++) {
    const mime = mimes[i];
    const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
      method: 'POST',
      headers: {
        'Content-Type': mime,
        'X-Image-Filename': `image_${i}.bin`
      },
      body: SIGNATURES[mime]
    });

    const res = await runUpload(req, {
      albumId: 'alb_draft',
      env: { VAULT_DB: db, VAULT_BUCKET: bucket },
      auth: { ownerId: 'owner_a' }
    });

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
  const db = createMockD1(baseAlbums());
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
    headers: { 'Content-Type': 'image/png', 'X-Image-Filename': 'fake.png' },
    body: spoofStream,
    duplex: 'half'
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket }, auth: { ownerId: 'owner_a' } });
  assert.equal(res.status, 415);
  assert.equal(streamCancelled, true);
  assert.equal(bucket.putCalls, 0);
  assert.equal(db.images.size, 0);
});

test('10. Empty body is rejected with 400 INVALID_OBJECT_BODY', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', 'X-Image-Filename': 'empty.jpg' },
    body: new Uint8Array(0)
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket }, auth: { ownerId: 'owner_a' } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'INVALID_OBJECT_BODY');
  assert.equal(bucket.putCalls, 0);
});

test('11, 12 & 13. Oversized stream (>25 MiB) without or with false Content-Length cancels stream with 413', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();

  async function testOversizedStream(withFalseHeader) {
    let bytesEnqueued = 0;
    let chunksEnqueued = 0;
    let streamCancelled = false;
    const chunkSize = 5 * 1024 * 1024; // 5 MiB

    // Unclosed stream with zero-prefetch queuing strategy; terminates only when server cancels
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
      'X-Image-Filename': 'bomb.png'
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

    const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket }, auth: { ownerId: 'owner_a' } });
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
  const db = createMockD1(baseAlbums());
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
    headers: { 'Content-Type': 'image/png', 'X-Image-Filename': 'chunked.png' },
    body: chunkedStream,
    duplex: 'half'
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket }, auth: { ownerId: 'owner_a' } });
  assert.equal(res.status, 201);
  const storedEntry = [...bucket.objects.values()][0];
  assert.equal(storedEntry.size, totalPayloadSize);
  assert.deepEqual(storedEntry.bytes, fullExpected);
});

test('14. D1 insert failure triggers R2 cleanup and masks internal DB error', async () => {
  const baseDb = createMockD1(baseAlbums());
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
    headers: { 'Content-Type': 'image/jpeg', 'X-Image-Filename': 'rollback.jpg' },
    body: SIGNATURES['image/jpeg']
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket }, auth: { ownerId: 'owner_a' } });
  assert.equal(res.status, 500);
  const raw = await res.text();
  assert.equal(raw.includes('SQLITE_IOERR'), false);
  assert.equal(raw.includes('secret_path'), false);
  assert.equal(bucket.putCalls, 1);
  assert.equal(bucket.deleteCalls, 1);
  assert.equal(bucket.objects.size, 0);
});

test('14b. D1 failure followed by R2 cleanup failure returns safe error and minimal safe operational log', async () => {
  const baseDb = createMockD1(baseAlbums());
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
      headers: { 'Content-Type': 'image/jpeg', 'X-Image-Filename': 'cleanup_fail.jpg' },
      body: SIGNATURES['image/jpeg']
    });

    const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket }, auth: { ownerId: 'owner_a' } });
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
    for (const forbidden of ['secret_bucket_token_abc', 'secret_db_node_xyz', 'albums/alb_draft/', 'owner_a']) {
      assert.equal(serializedLogs.includes(forbidden), false);
    }
  } finally {
    console.error = originalConsoleError;
  }
});

test('15. R2 storage failure prevents any D1 image metadata insert', async () => {
  const db = createMockD1(baseAlbums());
  const failingBucket = {
    async put() { throw new Error('R2_INTERNAL: secret_bucket_node'); },
    async get() { return null; },
    async head() { return null; },
    async delete() {}
  };

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', 'X-Image-Filename': 'r2fail.jpg' },
    body: SIGNATURES['image/jpeg']
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: failingBucket }, auth: { ownerId: 'owner_a' } });
  assert.equal(res.status, 500);
  const raw = await res.text();
  assert.equal(raw.includes('R2_INTERNAL'), false);
  assert.equal(raw.includes('secret_bucket_node'), false);
  assert.equal(db.images.size, 0);
});

test('16. Multi-frame animated GIF89a fixture preserves all frames and exact bytes in R2', async () => {
  const db = createMockD1(baseAlbums());
  const bucket = createMockR2();

  assert.equal(countGifFrames(ANIMATED_GIF_2FRAME_FIXTURE), 2);
  assert.equal(new TextDecoder().decode(ANIMATED_GIF_2FRAME_FIXTURE.subarray(22, 33)), 'NETSCAPE2.0');

  const req = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: { 'Content-Type': 'image/gif', 'X-Image-Filename': 'animated_2frame.gif' },
    body: ANIMATED_GIF_2FRAME_FIXTURE
  });

  const res = await runUpload(req, { env: { VAULT_DB: db, VAULT_BUCKET: bucket }, auth: { ownerId: 'owner_a' } });
  assert.equal(res.status, 201);

  const storedEntry = [...bucket.objects.values()][0];
  assert.equal(storedEntry.httpMetadata.contentType, 'image/gif');
  assert.equal(storedEntry.size, ANIMATED_GIF_2FRAME_FIXTURE.byteLength);
  assert.equal(countGifFrames(storedEntry.bytes), 2);
  assert.deepEqual(storedEntry.bytes, ANIMATED_GIF_2FRAME_FIXTURE);
});

test('17. CORS preflight and POST behavior enforce configured origin allowlist', async () => {
  const db = createMockD1(baseAlbums());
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
  assert.match(preflightRes.headers.get('Access-Control-Allow-Headers'), /X-Image-Filename/);

  const disallowed = new Request('https://imagevault.pages.dev/api/albums/alb_draft/images', {
    method: 'POST',
    headers: {
      Origin: 'https://evil.example',
      'Content-Type': 'image/jpeg',
      'X-Image-Filename': 'a.jpg'
    },
    body: SIGNATURES['image/jpeg']
  });
  const disallowedRes = await runUpload(disallowed, { env, auth: { ownerId: 'owner_a' } });
  assert.equal(disallowedRes.status, 403);
  assert.equal(disallowedRes.headers.get('Access-Control-Allow-Origin'), null);
});
