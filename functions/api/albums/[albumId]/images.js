import { ApiError } from '../../_lib/errors.js';
import { createSuccessResponse } from '../../_lib/response.js';
import {
  extractBearerToken,
  hashTokenSha256,
  constantTimeEqual
} from '../../_lib/auth.js';
import {
  assertD1Binding,
  getAlbumForCapabilityCheck,
  getAlbumUploadStats,
  addDraftAlbumImageWithToken,
  MAX_IMAGES_PER_ALBUM,
  MAX_ALBUM_TOTAL_BYTES
} from '../../_lib/database.js';
import {
  assertR2Binding,
  buildAlbumObjectKey,
  putObject,
  deleteObject
} from '../../_lib/storage.js';
import { enforceRateLimit } from '../../_lib/rate-limit.js';
import {
  assertAllowedMethods,
  validateQueryParams
} from '../../_lib/validation.js';
import {
  parseAndValidateImageContentType,
  validateUploadFilename,
  readAndValidateImageStream
} from '../../_lib/upload.js';

const ID_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function generateImageId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  throw new ApiError(500, 'INTERNAL_ERROR', 'Secure ID generator is unavailable.');
}

export async function onRequest(context) {
  const { request, env, params, data } = context;
  const requestId = data?.requestId;

  // 1. Method, Bearer Token syntax & path validation before any storage work
  assertAllowedMethods(request, ['POST']);
  const uploadToken = extractBearerToken(request);

  const url = new URL(request.url);
  validateQueryParams(url, []);

  const albumId = typeof params?.albumId === 'string' ? params.albumId : '';
  if (!ID_SEGMENT_PATTERN.test(albumId)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid album identifier.');
  }

  // 2. Verify required D1 & R2 bindings
  assertD1Binding(env);
  assertR2Binding(env);

  // 3. Anonymous upload rate limit (40 uploads per 10 minutes per hashed IP)
  await enforceRateLimit(env, request, {
    scope: 'upload_image',
    maxRequests: 40,
    windowMs: 600_000
  });

  // 4. Verify album exists & Bearer uploadToken matches SHA-256 hash in constant time
  const tokenHash = await hashTokenSha256(uploadToken);
  const album = await getAlbumForCapabilityCheck(env, albumId);

  if (!album || !album.uploadTokenHash || !constantTimeEqual(album.uploadTokenHash, tokenHash)) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or missing upload token for this album.');
  }
  if (album.status !== 'draft') {
    throw new ApiError(409, 'ALBUM_NOT_EDITABLE', 'Images can only be uploaded to draft albums.');
  }
  if (album.uploadTokenExpiresAt && Date.parse(album.uploadTokenExpiresAt) <= Date.now()) {
    throw new ApiError(401, 'UPLOAD_TOKEN_EXPIRED', 'Upload capability token has expired.');
  }

  // 5. Enforce per-album image count & byte quota before reading body stream
  const stats = await getAlbumUploadStats(env, albumId);
  if (stats.imageCount >= MAX_IMAGES_PER_ALBUM) {
    throw new ApiError(409, 'ALBUM_LIMIT_REACHED', `Maximum ${MAX_IMAGES_PER_ALBUM} images per album allowed.`);
  }
  if (stats.totalBytes >= MAX_ALBUM_TOTAL_BYTES) {
    throw new ApiError(409, 'ALBUM_LIMIT_REACHED', 'Album total byte quota reached.');
  }

  // 6. Validate MIME, filename, stream bytes (<=25 MiB) & binary signature
  const declaredMime = parseAndValidateImageContentType(request);
  const originalFilename = validateUploadFilename(request);
  const { bytes, sizeBytes, contentType } = await readAndValidateImageStream(request, declaredMime);

  if (stats.totalBytes + sizeBytes > MAX_ALBUM_TOTAL_BYTES) {
    throw new ApiError(413, 'ALBUM_LIMIT_REACHED', 'Upload exceeds remaining album size quota.');
  }

  // 7. Server-side ID and private R2 key generation
  const imageId = generateImageId();
  const r2Key = buildAlbumObjectKey(albumId, imageId);

  // 8. Store untouched original bytes in private R2 bucket
  await putObject(env, {
    key: r2Key,
    body: bytes,
    contentType,
    sizeBytes
  });

  // 9. Atomic draft insert in D1; rollback R2 object if D1 fails or state changed
  let inserted;
  try {
    inserted = await addDraftAlbumImageWithToken(env, {
      id: imageId,
      albumId,
      uploadTokenHash: tokenHash,
      r2Key,
      originalFilename,
      contentType,
      sizeBytes
    });

    if (!inserted) {
      throw new ApiError(409, 'ALBUM_NOT_EDITABLE', 'Album is no longer available for draft uploads.');
    }
  } catch (dbErr) {
    try {
      await deleteObject(env, r2Key);
    } catch (cleanupErr) {
      console.error('R2 rollback cleanup failed', {
        requestId,
        errorName: typeof cleanupErr?.name === 'string' ? cleanupErr.name : 'Error'
      });
    }
    throw dbErr;
  }

  return createSuccessResponse(
    {
      image: {
        id: inserted.id,
        albumId: inserted.albumId,
        position: inserted.position,
        originalFilename: inserted.originalFilename,
        contentType: inserted.contentType,
        sizeBytes: inserted.sizeBytes,
        createdAt: inserted.createdAt
      }
    },
    {
      status: 201,
      requestId
    }
  );
}
