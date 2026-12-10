import { ApiError } from '../api/_lib/errors.js';
import { hashTokenSha256, isValidTokenSyntax } from '../api/_lib/auth.js';
import {
  assertD1Binding,
  getShareableAlbumByTokenHash,
  listAlbumImages
} from '../api/_lib/database.js';
import {
  checkFailedTokenRateLimit,
  recordFailedTokenAttempt
} from '../api/_lib/rate-limit.js';

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exp);
  return `${value >= 10 || exp === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exp]}`;
}

function htmlResponse(html, status, requestMethod = 'GET', extraHeaders = {}) {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Robots-Tag': 'noindex, nofollow',
    ...extraHeaders
  });

  return new Response(requestMethod === 'HEAD' ? null : html, {
    status,
    headers
  });
}

function renderStatusPage(title, heading, message) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, nofollow">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="/css/share.css">
</head>
<body>
  <main class="share-container">
    <section class="status-card">
      <h1>${escapeHtml(heading)}</h1>
      <p>${escapeHtml(message)}</p>
    </section>
  </main>
</body>
</html>`;
}

function renderAlbumPage(shareToken, album, images) {
  const cardsHtml = images.map((img, idx) => {
    const safeName = escapeHtml(img.originalFilename);
    const safeMime = escapeHtml(img.contentType);
    const safeSize = escapeHtml(formatBytes(img.sizeBytes));
    const mediaSrc = `/media/${encodeURIComponent(shareToken)}/${encodeURIComponent(img.id)}`;

    return `      <article class="image-card">
        <figure>
          <img src="${mediaSrc}" alt="${safeName}">
          <figcaption>
            <strong class="image-title">#${idx + 1} — ${safeName}</strong>
            <span class="image-meta">${safeMime} • ${safeSize}</span>
          </figcaption>
        </figure>
      </article>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, nofollow">
  <title>ImageVault — Shared Album (${images.length} ${images.length === 1 ? 'image' : 'images'})</title>
  <link rel="stylesheet" href="/css/share.css">
</head>
<body>
  <main class="share-container">
    <header class="share-header">
      <h1>ImageVault Shared Album</h1>
      <p class="share-meta">
        <span>Total Images: ${images.length}</span>
        <span>Published (UTC): ${escapeHtml(album.publishedAt)}</span>
        <span>Expires (UTC): ${escapeHtml(album.expiresAt)}</span>
      </p>
    </header>
    <section class="image-list" aria-label="Shared Images">
${cardsHtml}
    </section>
  </main>
</body>
</html>`;
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = (request.method || '').toUpperCase();

  if (method !== 'GET' && method !== 'HEAD') {
    return htmlResponse(
      renderStatusPage('Method Not Allowed', '405 — Method Not Allowed', 'Only GET and HEAD requests are supported.'),
      405,
      method,
      { Allow: 'GET, HEAD' }
    );
  }

  try {
    assertD1Binding(env);
    await checkFailedTokenRateLimit(env, request, 'public_share_miss');

    const shareToken = typeof params?.shareToken === 'string' ? params.shareToken : '';
    if (!isValidTokenSyntax(shareToken)) {
      await recordFailedTokenAttempt(env, request, 'public_share_miss');
      return htmlResponse(
        renderStatusPage('Album Not Found', '404 — Album Not Found', 'This shared album link is invalid or unavailable.'),
        404,
        method
      );
    }

    const shareTokenHash = await hashTokenSha256(shareToken);
    const album = await getShareableAlbumByTokenHash(env, shareTokenHash);

    if (!album || album.status === 'draft') {
      await recordFailedTokenAttempt(env, request, 'public_share_miss');
      return htmlResponse(
        renderStatusPage('Album Not Found', '404 — Album Not Found', 'This shared album link does not exist.'),
        404,
        method
      );
    }

    const isExpired = !album.expiresAt || Date.parse(album.expiresAt) <= Date.now();
    if (album.status === 'revoked' || isExpired) {
      return htmlResponse(
        renderStatusPage('Album Expired', '410 — Album Expired', 'This shared album has expired and is no longer available.'),
        410,
        method
      );
    }

    const images = await listAlbumImages(env, album.id);
    if (images.length === 0) {
      return htmlResponse(
        renderStatusPage('Album Unavailable', '404 — Album Unavailable', 'No images are available in this album.'),
        404,
        method
      );
    }

    return htmlResponse(renderAlbumPage(shareToken, album, images), 200, method);
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) {
      return htmlResponse(
        renderStatusPage('Too Many Requests', '429 — Rate Limit Exceeded', 'Too many requests. Please try again later.'),
        429,
        method,
        err.headers
      );
    }
    console.error('Public share page error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
    return htmlResponse(
      renderStatusPage('Service Unavailable', '500 — Temporary Error', 'Unable to load this shared album right now.'),
      500,
      method
    );
  }
}
