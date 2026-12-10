import { ApiError } from '../../api/_lib/errors.js';
import { hashTokenSha256, isValidTokenSyntax } from '../../api/_lib/auth.js';
import {
  assertD1Binding,
  getShareableAlbumByTokenHash,
  getAlbumImageByIdAndAlbum
} from '../../api/_lib/database.js';
import {
  assertR2Binding,
  getObject,
  headObject
} from '../../api/_lib/storage.js';
import {
  checkFailedTokenRateLimit,
  recordFailedTokenAttempt
} from '../../api/_lib/rate-limit.js';

const IMAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function buildMediaHeaders(extra = {}) {
  return new Headers({
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Robots-Tag': 'noindex, nofollow',
    ...extra
  });
}

function emptyError(status, method, extra = {}) {
  return new Response(method === 'HEAD' ? null : 'Unavailable', {
    status,
    headers: buildMediaHeaders({ 'Content-Type': 'text/plain; charset=utf-8', ...extra })
  });
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = (request.method || '').toUpperCase();

  if (method !== 'GET' && method !== 'HEAD') {
    return emptyError(405, method, { Allow: 'GET, HEAD' });
  }

  try {
    assertD1Binding(env);
    assertR2Binding(env);
    await checkFailedTokenRateLimit(env, request, 'public_media_miss');

    const shareToken = typeof params?.shareToken === 'string' ? params.shareToken : '';
    const imageId = typeof params?.imageId === 'string' ? params.imageId : '';

    if (!isValidTokenSyntax(shareToken) || !IMAGE_ID_PATTERN.test(imageId)) {
      await recordFailedTokenAttempt(env, request, 'public_media_miss');
      return emptyError(404, method);
    }

    const shareTokenHash = await hashTokenSha256(shareToken);
    const album = await getShareableAlbumByTokenHash(env, shareTokenHash);

    if (!album || album.status === 'draft') {
      await recordFailedTokenAttempt(env, request, 'public_media_miss');
      return emptyError(404, method);
    }

    const isExpired = !album.expiresAt || Date.parse(album.expiresAt) <= Date.now();
    if (album.status === 'revoked' || isExpired) {
      return emptyError(410, method);
    }

    const image = await getAlbumImageByIdAndAlbum(env, { imageId, albumId: album.id });
    if (!image) {
      return emptyError(404, method);
    }

    if (method === 'HEAD') {
      const head = await headObject(env, image.r2Key);
      if (!head) {
        return emptyError(404, method);
      }
      const headers = buildMediaHeaders({
        'Content-Type': head.httpMetadata?.contentType || image.contentType
      });
      if (typeof head.size === 'number') {
        headers.set('Content-Length', String(head.size));
      }
      return new Response(null, { status: 200, headers });
    }

    const obj = await getObject(env, image.r2Key);
    if (!obj || obj.body === null) {
      return emptyError(404, method);
    }

    const headers = buildMediaHeaders({
      'Content-Type': obj.httpMetadata?.contentType || image.contentType
    });
    if (typeof obj.size === 'number') {
      headers.set('Content-Length', String(obj.size));
    }

    return new Response(obj.body, { status: 200, headers });
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) {
      return emptyError(429, method, err.headers);
    }
    console.error('Direct media access error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
    return emptyError(500, method);
  }
}
