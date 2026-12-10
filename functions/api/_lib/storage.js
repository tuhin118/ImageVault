import { ApiError } from './errors.js';

const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
]);

const MAX_OBJECT_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB declared limit
const MAX_OBJECT_KEY_LENGTH = 512;
const SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const OBJECT_KEY_PATTERN = /^albums\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,128})$/;

function getKnownBodyByteLength(body) {
  if (body instanceof ArrayBuffer) {
    return body.byteLength;
  }
  if (ArrayBuffer.isView(body)) {
    return body.byteLength;
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return body.size;
  }
  if (typeof body === 'string') {
    return new TextEncoder().encode(body).byteLength;
  }
  return null;
}

function mapStorageException(err, operationName) {
  if (err instanceof ApiError) return err;

  // Log only minimal operational metadata; never log object keys, contents, or raw R2 messages
  console.error('R2 operation error', {
    operation: operationName,
    errorName: typeof err?.name === 'string' ? err.name : 'Error'
  });

  return new ApiError(500, 'STORAGE_ERROR', 'Storage operation failed.');
}

async function executeR2(operationName, task) {
  try {
    return await task();
  } catch (err) {
    throw mapStorageException(err, operationName);
  }
}

export function assertR2Binding(env) {
  const bucket = env && typeof env === 'object' ? env.VAULT_BUCKET : null;
  if (
    !bucket
    || typeof bucket.put !== 'function'
    || typeof bucket.get !== 'function'
    || typeof bucket.head !== 'function'
    || typeof bucket.delete !== 'function'
  ) {
    throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'Object storage service is not configured.');
  }
  return bucket;
}

export function validateObjectKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_OBJECT_KEY_LENGTH) {
    throw new ApiError(400, 'INVALID_OBJECT_KEY', 'Invalid storage object key.');
  }

  if (
    key.includes('..')
    || key.includes('\\')
    || key.includes('\0')
    || key.includes('%')
    || key.includes('?')
    || key.includes('#')
  ) {
    throw new ApiError(400, 'INVALID_OBJECT_KEY', 'Invalid storage object key.');
  }

  if (!OBJECT_KEY_PATTERN.test(key)) {
    throw new ApiError(400, 'INVALID_OBJECT_KEY', 'Object key must match albums/{albumId}/{imageId}.');
  }

  return key;
}

export function buildAlbumObjectKey(albumId, imageId) {
  if (typeof albumId !== 'string' || !SEGMENT_PATTERN.test(albumId)) {
    throw new ApiError(400, 'INVALID_OBJECT_KEY', 'Invalid album identifier for object key.');
  }
  if (typeof imageId !== 'string' || !SEGMENT_PATTERN.test(imageId)) {
    throw new ApiError(400, 'INVALID_OBJECT_KEY', 'Invalid image identifier for object key.');
  }
  return validateObjectKey(`albums/${albumId}/${imageId}`);
}

function validateContentType(contentType) {
  if (typeof contentType !== 'string') {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Image contentType is required.');
  }
  const normalized = contentType.trim().toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(normalized)) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported image contentType.');
  }
  return normalized;
}

function validatePutBodyAndSize(body, sizeBytes) {
  if (body === null || body === undefined) {
    throw new ApiError(400, 'INVALID_OBJECT_BODY', 'Object body is required.');
  }

  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new ApiError(400, 'INVALID_OBJECT_SIZE', 'Declared sizeBytes must be a positive integer.');
  }

  if (sizeBytes > MAX_OBJECT_SIZE_BYTES) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Declared file size exceeds 25 MB limit.');
  }

  // Note: For ReadableStream bodies, knownByteLength is null; the future Upload API
  // must enforce actual incoming stream byte counting up to the 25 MB limit.
  const knownByteLength = getKnownBodyByteLength(body);
  if (knownByteLength !== null) {
    if (knownByteLength <= 0) {
      throw new ApiError(400, 'INVALID_OBJECT_BODY', 'Object body must not be empty.');
    }
    if (knownByteLength > MAX_OBJECT_SIZE_BYTES) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Object body exceeds 25 MB limit.');
    }
    if (knownByteLength !== sizeBytes) {
      throw new ApiError(400, 'INVALID_OBJECT_SIZE', 'Declared sizeBytes does not match object body size.');
    }
  }
}

export async function putObject(env, { key, body, contentType, sizeBytes } = {}) {
  const bucket = assertR2Binding(env);
  const validatedKey = validateObjectKey(key);
  const cleanContentType = validateContentType(contentType);
  validatePutBodyAndSize(body, sizeBytes);

  // Store original image bytes (including animated GIFs) untouched with exact httpMetadata.contentType
  const result = await executeR2('putObject', () =>
    bucket.put(validatedKey, body, {
      httpMetadata: {
        contentType: cleanContentType
      }
    })
  );

  return {
    key: result?.key || validatedKey,
    size: typeof result?.size === 'number' ? result.size : sizeBytes,
    etag: result?.etag ?? null,
    httpMetadata: {
      contentType: result?.httpMetadata?.contentType || cleanContentType
    },
    uploaded: result?.uploaded ?? null
  };
}

export async function getObject(env, key) {
  const bucket = assertR2Binding(env);
  const validatedKey = validateObjectKey(key);

  const obj = await executeR2('getObject', () => bucket.get(validatedKey));
  if (!obj) {
    return null;
  }

  return {
    key: obj.key || validatedKey,
    body: obj.body ?? null,
    size: typeof obj.size === 'number' ? obj.size : null,
    etag: obj.etag ?? null,
    httpMetadata: {
      contentType: obj.httpMetadata?.contentType ?? null
    },
    uploaded: obj.uploaded ?? null
  };
}

export async function headObject(env, key) {
  const bucket = assertR2Binding(env);
  const validatedKey = validateObjectKey(key);

  const obj = await executeR2('headObject', () => bucket.head(validatedKey));
  if (!obj) {
    return null;
  }

  return {
    key: obj.key || validatedKey,
    size: typeof obj.size === 'number' ? obj.size : null,
    etag: obj.etag ?? null,
    httpMetadata: {
      contentType: obj.httpMetadata?.contentType ?? null
    },
    uploaded: obj.uploaded ?? null
  };
}

export async function deleteObject(env, key) {
  const bucket = assertR2Binding(env);
  const validatedKey = validateObjectKey(key);

  // R2 delete is inherently idempotent whether the key exists or not
  await executeR2('deleteObject', () => bucket.delete(validatedKey));

  return {
    deleted: true,
    key: validatedKey
  };
}
