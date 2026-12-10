import { ApiError } from '../_lib/errors.js';
import { createSuccessResponse } from '../_lib/response.js';
import { generateCapabilityToken, hashTokenSha256 } from '../_lib/auth.js';
import {
  assertD1Binding,
  createAnonymousAlbum,
  MAX_IMAGES_PER_ALBUM,
  MAX_ALBUM_TOTAL_BYTES
} from '../_lib/database.js';
import { enforceRateLimit } from '../_lib/rate-limit.js';
import { assertAllowedMethods, validateQueryParams } from '../_lib/validation.js';
import { MAX_UPLOAD_BYTES } from '../_lib/upload.js';

function generateAlbumId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  throw new ApiError(500, 'INTERNAL_ERROR', 'Secure ID generator is unavailable.');
}

export async function onRequest(context) {
  const { request, env, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['POST']);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);

  // Anonymous album creation rate limit (10 albums per 10 minutes per hashed IP)
  await enforceRateLimit(env, request, {
    scope: 'create_album',
    maxRequests: 10,
    windowMs: 600_000
  });

  // Reject unexpected non-empty request bodies
  const cl = request.headers.get('Content-Length');
  if (cl !== null && Number(cl.trim()) > 1024) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request payload is too large.');
  }

  const albumId = generateAlbumId();
  const uploadToken = generateCapabilityToken();
  const uploadTokenHash = await hashTokenSha256(uploadToken);

  const album = await createAnonymousAlbum(env, {
    id: albumId,
    uploadTokenHash
  });

  // Return raw uploadToken ONCE to album creator; D1 stores only its SHA-256 hash
  return createSuccessResponse(
    {
      album: {
        id: album.id,
        status: album.status,
        createdAt: album.createdAt,
        uploadTokenExpiresAt: album.uploadTokenExpiresAt,
        maxImages: MAX_IMAGES_PER_ALBUM,
        maxImageSizeBytes: MAX_UPLOAD_BYTES,
        maxAlbumTotalBytes: MAX_ALBUM_TOTAL_BYTES
      },
      uploadToken
    },
    {
      status: 201,
      requestId
    }
  );
}
