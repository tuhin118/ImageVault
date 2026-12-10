import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertR2Binding,
  validateObjectKey,
  buildAlbumObjectKey,
  putObject,
  getObject,
  headObject,
  deleteObject
} from '../functions/api/_lib/storage.js';
import { inspectEnvironment } from '../functions/api/_lib/env.js';
import { ApiError } from '../functions/api/_lib/errors.js';

function createMockR2() {
  const objects = new Map();

  function toUint8Array(body) {
    if (body instanceof Uint8Array) return new Uint8Array(body);
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) {
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    }
    if (typeof body === 'string') return new TextEncoder().encode(body);
    throw new Error('Unsupported mock body type');
  }

  return {
    objects,
    async put(key, body, options = {}) {
      const bytes = toUint8Array(body);
      const contentType = options?.httpMetadata?.contentType || null;
      const entry = {
        key,
        bytes,
        size: bytes.byteLength,
        etag: `mock-etag-${key}`,
        httpMetadata: { contentType },
        uploaded: '2026-12-10T06:00:00.000Z'
      };
      objects.set(key, entry);
      return {
        key: entry.key,
        size: entry.size,
        etag: entry.etag,
        httpMetadata: { ...entry.httpMetadata },
        uploaded: entry.uploaded
      };
    },
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      const copy = new Uint8Array(entry.bytes);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        }
      });
      return {
        key: entry.key,
        body: stream,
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

async function readStreamToUint8Array(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

test('1. Missing or invalid R2 binding throws 503 STORAGE_UNAVAILABLE', async () => {
  for (const badEnv of [undefined, null, {}, { VAULT_BUCKET: null }, { VAULT_BUCKET: {} }]) {
    assert.throws(
      () => assertR2Binding(badEnv),
      (err) => err instanceof ApiError && err.status === 503 && err.code === 'STORAGE_UNAVAILABLE'
    );
  }

  await assert.rejects(
    () => getObject({}, 'albums/alb_1/img_1'),
    (err) => err instanceof ApiError && err.status === 503 && err.code === 'STORAGE_UNAVAILABLE'
  );
});

test('2. Valid R2 binding is detected by assertR2Binding and inspectEnvironment', () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };

  assert.equal(assertR2Binding(env), mockR2);
  const envStatus = inspectEnvironment(env);
  assert.equal(envStatus.bindings.r2Bucket, true);
  assert.equal(envStatus.bindings.d1Database, false);
});

test('3. Successful object put stores key, size, and httpMetadata.contentType', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  const key = buildAlbumObjectKey('alb_100', 'img_001');
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  const stored = await putObject(env, {
    key,
    body: bytes,
    contentType: 'image/jpeg',
    sizeBytes: bytes.byteLength
  });

  assert.equal(stored.key, 'albums/alb_100/img_001');
  assert.equal(stored.size, bytes.byteLength);
  assert.equal(stored.httpMetadata.contentType, 'image/jpeg');
  assert.equal(mockR2.objects.has('albums/alb_100/img_001'), true);
});

test('4. Object get retrieves stored object body stream and metadata', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  const key = 'albums/alb_100/img_002';
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  await putObject(env, {
    key,
    body: payload,
    contentType: 'image/png',
    sizeBytes: payload.byteLength
  });

  const fetched = await getObject(env, key);
  assert.ok(fetched);
  assert.equal(fetched.key, key);
  assert.equal(fetched.size, payload.byteLength);
  assert.equal(fetched.httpMetadata.contentType, 'image/png');
  const fetchedBytes = await readStreamToUint8Array(fetched.body);
  assert.deepEqual(fetchedBytes, payload);
});

test('5. Object head returns metadata without body', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  const key = 'albums/alb_100/img_003';
  const payload = new Uint8Array([1, 2, 3, 4]);

  await putObject(env, {
    key,
    body: payload,
    contentType: 'image/webp',
    sizeBytes: payload.byteLength
  });

  const head = await headObject(env, key);
  assert.ok(head);
  assert.equal(head.key, key);
  assert.equal(head.size, 4);
  assert.equal(head.httpMetadata.contentType, 'image/webp');
  assert.equal('body' in head, false);
});

test('6. Object delete removes existing object cleanly', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  const key = 'albums/alb_100/img_004';
  const payload = new Uint8Array([10, 20, 30]);

  await putObject(env, {
    key,
    body: payload,
    contentType: 'image/avif',
    sizeBytes: payload.byteLength
  });
  assert.ok(await headObject(env, key));

  const delRes = await deleteObject(env, key);
  assert.deepEqual(delRes, { deleted: true, key });
  assert.equal(await headObject(env, key), null);
  assert.equal(await getObject(env, key), null);
});

test('7. Missing object handling returns null safely for getObject and headObject', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };

  assert.equal(await getObject(env, 'albums/alb_missing/img_missing'), null);
  assert.equal(await headObject(env, 'albums/alb_missing/img_missing'), null);
});

test('8. Invalid object keys and path traversal attempts are rejected before R2 calls', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };

  const invalidKeys = [
    '',
    '   ',
    null,
    'albums/alb_1',
    'albums/alb_1/img_1/extra',
    'albums/../secret/img_1',
    'albums/alb_1/..',
    'albums/alb_1/img_1.jpg',
    'albums/alb_1\\img_1',
    'albums/alb_1/img_1\0',
    'albums/alb_1/img_1?public=1',
    'albums/alb_1/img%2e%2e',
    'other/alb_1/img_1'
  ];

  for (const badKey of invalidKeys) {
    assert.throws(
      () => validateObjectKey(badKey),
      (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_OBJECT_KEY'
    );
    await assert.rejects(
      () => getObject(env, badKey),
      (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_OBJECT_KEY'
    );
  }

  assert.throws(
    () => buildAlbumObjectKey('../alb', 'img_1'),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_OBJECT_KEY'
  );
});

test('9. Invalid MIME types are rejected with 415 UNSUPPORTED_MEDIA_TYPE', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  const payload = new Uint8Array([1, 2, 3]);

  for (const badMime of ['image/svg+xml', 'text/html', 'application/octet-stream', '', null]) {
    await assert.rejects(
      () => putObject(env, {
        key: 'albums/alb_1/img_1',
        body: payload,
        contentType: badMime,
        sizeBytes: payload.byteLength
      }),
      (err) => err instanceof ApiError && err.status === 415 && err.code === 'UNSUPPORTED_MEDIA_TYPE'
    );
  }

  assert.equal(mockR2.objects.size, 0);
});

test('10. Invalid or over-limit declared size (> 25 MB) is rejected', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  const payload = new Uint8Array([1, 2, 3, 4]);

  for (const badSize of [0, -5, 1.5, '4', null]) {
    await assert.rejects(
      () => putObject(env, {
        key: 'albums/alb_1/img_1',
        body: payload,
        contentType: 'image/png',
        sizeBytes: badSize
      }),
      (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_OBJECT_SIZE'
    );
  }

  // Mismatch between body byteLength and declared sizeBytes
  await assert.rejects(
    () => putObject(env, {
      key: 'albums/alb_1/img_1',
      body: payload,
      contentType: 'image/png',
      sizeBytes: 999
    }),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_OBJECT_SIZE'
  );

  // Over 25 MB limit (using ReadableStream body where byte length is declared)
  const overLimitBytes = 25 * 1024 * 1024 + 1;
  const dummyStream = new ReadableStream();
  await assert.rejects(
    () => putObject(env, {
      key: 'albums/alb_1/img_over',
      body: dummyStream,
      contentType: 'image/jpeg',
      sizeBytes: overLimitBytes
    }),
    (err) => err instanceof ApiError && err.status === 413 && err.code === 'PAYLOAD_TOO_LARGE'
  );

  assert.equal(mockR2.objects.size, 0);
});

test('11. R2 internal driver exceptions are safely masked from callers', async () => {
  const failingEnv = {
    VAULT_BUCKET: {
      async put() {
        throw new Error('R2_INTERNAL: account_secret_bucket_path_failure');
      },
      async get() {
        throw new Error('R2_INTERNAL: raw_connection_string_leak');
      },
      async head() {
        throw new Error('R2_INTERNAL: internal_node_id');
      },
      async delete() {
        throw new Error('R2_INTERNAL: internal_delete_trace');
      }
    }
  };

  const payload = new Uint8Array([1, 2, 3]);
  const calls = [
    () => putObject(failingEnv, {
      key: 'albums/alb_1/img_1',
      body: payload,
      contentType: 'image/jpeg',
      sizeBytes: payload.byteLength
    }),
    () => getObject(failingEnv, 'albums/alb_1/img_1'),
    () => headObject(failingEnv, 'albums/alb_1/img_1'),
    () => deleteObject(failingEnv, 'albums/alb_1/img_1')
  ];

  for (const call of calls) {
    await assert.rejects(
      call,
      (err) =>
        err instanceof ApiError
        && err.status === 500
        && err.code === 'STORAGE_ERROR'
        && err.message === 'Storage operation failed.'
        && !err.message.includes('R2_INTERNAL')
    );
  }
});

test('12. Original binary image bytes and contentType metadata are preserved without modification', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  const originalAvifBytes = new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
    0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00
  ]);

  await putObject(env, {
    key: 'albums/alb_orig/img_avif',
    body: originalAvifBytes,
    contentType: 'IMAGE/AVIF',
    sizeBytes: originalAvifBytes.byteLength
  });

  const fetched = await getObject(env, 'albums/alb_orig/img_avif');
  assert.equal(fetched.httpMetadata.contentType, 'image/avif');
  const storedBytes = await readStreamToUint8Array(fetched.body);
  assert.deepEqual(storedBytes, originalAvifBytes);
});

test('13. Animated GIF content bytes are stored and retrieved byte-for-byte intact', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  // Minimal GIF89a header + Netscape 2.0 loop extension + graphic control + trailer
  const animatedGifBytes = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53,
    0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30, 0x03, 0x01, 0x00, 0x00, 0x00, 0x3b
  ]);

  await putObject(env, {
    key: 'albums/alb_gif/img_anim',
    body: animatedGifBytes,
    contentType: 'image/gif',
    sizeBytes: animatedGifBytes.byteLength
  });

  const fetched = await getObject(env, 'albums/alb_gif/img_anim');
  assert.equal(fetched.httpMetadata.contentType, 'image/gif');
  const retrievedBytes = await readStreamToUint8Array(fetched.body);
  assert.deepEqual(retrievedBytes, animatedGifBytes);
});

test('14. Delete operation is idempotent for missing or already-deleted keys', async () => {
  const mockR2 = createMockR2();
  const env = { VAULT_BUCKET: mockR2 };
  const key = 'albums/alb_idem/img_1';

  // Delete never-created key
  const firstDel = await deleteObject(env, key);
  assert.deepEqual(firstDel, { deleted: true, key });

  // Create, delete once, delete again
  const bytes = new Uint8Array([7, 8, 9]);
  await putObject(env, {
    key,
    body: bytes,
    contentType: 'image/webp',
    sizeBytes: bytes.byteLength
  });

  const secondDel = await deleteObject(env, key);
  const thirdDel = await deleteObject(env, key);
  assert.deepEqual(secondDel, { deleted: true, key });
  assert.deepEqual(thirdDel, { deleted: true, key });
  assert.equal(await headObject(env, key), null);
});
