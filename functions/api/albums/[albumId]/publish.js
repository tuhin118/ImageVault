import { ApiError } from '../../_lib/errors.js';
import { createSuccessResponse } from '../../_lib/response.js';
import {
  extractBearerToken,
  generateCapabilityToken,
  hashTokenSha256,
  constantTimeEqual
} from '../../_lib/auth.js';
import {
  assertD1Binding,
  getAlbumForCapabilityCheck,
  listAlbumImages,
  publishAnonymousAlbum,
  PUBLISH_EXPIRATION_SECONDS
} from '../../_lib/database.js';
import { assertR2Binding, headObject } from '../../_lib/storage.js';
import { enforceRateLimit } from '../../_lib/rate-limit.js';
import { assertAllowedMethods, validateQueryParams } from '../../_lib/validation.js';

const ID_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export async function onRequest(context) {
  const { request, env, params, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['POST']);
  const uploadToken = extractBearerToken(request);

  const url = new URL(request.url);
  validateQueryParams(url, []);

  const albumId = typeof params?.albumId === 'string' ? params.albumId : '';
  if (!ID_SEGMENT_PATTERN.test(albumId)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid album identifier.');
  }

  assertD1Binding(env);
  assertR2Binding(env);

  await enforceRateLimit(env, request, {
    scope: 'publish_album',
    maxRequests: 20,
    windowMs: 600_000
  });

  const uploadTokenHash = await hashTokenSha256(uploadToken);
  const album = await getAlbumForCapabilityCheck(env, albumId);

  if (!album || !album.uploadTokenHash || !constantTimeEqual(album.uploadTokenHash, uploadTokenHash)) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or missing upload token for this album.');
  }
  if (album.status !== 'draft') {
    throw new ApiError(409, 'ALBUM_NOT_EDITABLE', 'Album has already been published or revoked.');
  }
  if (album.uploadTokenExpiresAt && Date.parse(album.uploadTokenExpiresAt) <= Date.now()) {
    throw new ApiError(401, 'UPLOAD_TOKEN_EXPIRED', 'Upload capability token has expired.');
  }

  // Verify album is non-empty and all staged images actually exist in private R2 storage
  const images = await listAlbumImages(env, albumId);
  if (images.length === 0) {
    throw new ApiError(400, 'EMPTY_ALBUM', 'Cannot publish an empty album.');
  }

  const r2Checks = await Promise.all(images.map((img) => headObject(env, img.r2Key)));
  if (r2Checks.some((meta) => meta === null)) {
    throw new ApiError(409, 'INCOMPLETE_UPLOAD', 'One or more album images are missing from storage.');
  }

  // Generate distinct high-entropy shareToken; store only its SHA-256 hash in D1
  const shareToken = generateCapabilityToken();
  const shareTokenHash = await hashTokenSha256(shareToken);

  const published = await publishAnonymousAlbum(env, {
    albumId,
    uploadTokenHash,
    shareTokenHash
  });

  if (!published) {
    throw new ApiError(409, 'ALBUM_NOT_EDITABLE', 'Album could not be published.');
  }

  const sharePath = `/a/${shareToken}`;
  const shareUrl = new URL(sharePath, url.origin).toString();

  return createSuccessResponse(
    {
      albumId: published.id,
      status: published.status,
      imageCount: images.length,
      publishedAt: published.publishedAt,
      expiresAt: published.expiresAt,
      expiresInSeconds: PUBLISH_EXPIRATION_SECONDS,
      sharePath,
      shareUrl
    },
    {
      status: 200,
      requestId
    }
  );
}
