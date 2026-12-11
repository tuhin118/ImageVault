import { ApiError } from './errors.js';
import { assertD1Binding } from './database.js';

function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (typeof cfIp === 'string' && cfIp.trim().length > 0) {
    return cfIp.trim();
  }
  return 'unknown';
}

async function computePrivacyBucketKey(request, scope, windowStartMs) {
  const ip = getClientIp(request);
  const raw = `${scope}|${windowStartMs}|${ip}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `rl:${scope}:${hex}`;
}

export async function enforceRateLimit(env, request, {
  scope,
  maxRequests,
  windowMs,
  nowMs = Date.now()
}) {
  const db = assertD1Binding(env);
  const windowStart = Math.floor(nowMs / windowMs) * windowMs;
  const bucketKey = await computePrivacyBucketKey(request, scope, windowStart);
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000));

  const sql = `
    INSERT INTO rate_limits (bucket_key, window_start, request_count)
    VALUES (?, ?, 1)
    ON CONFLICT(bucket_key) DO UPDATE SET
      request_count = CASE
        WHEN rate_limits.window_start = excluded.window_start
          THEN rate_limits.request_count + 1
        ELSE 1
      END,
      window_start = excluded.window_start
    RETURNING request_count
  `;

  let row;
  try {
    row = await db.prepare(sql).bind(bucketKey, windowStart).first();
  } catch (err) {
    console.error('Rate limit check error', {
      scope,
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
    throw new ApiError(500, 'DATABASE_ERROR', 'Unable to verify request rate limit.');
  }

  const count = Number(row?.request_count || 0);
  if (count > maxRequests) {
    throw new ApiError(
      429,
      'RATE_LIMITED',
      'Too many requests. Please try again later.',
      { 'Retry-After': String(retryAfterSeconds) }
    );
  }
}

export async function checkFailedTokenRateLimit(env, request, scope, maxMisses = 25, windowMs = 300_000, nowMs = Date.now()) {
  const db = assertD1Binding(env);
  const windowStart = Math.floor(nowMs / windowMs) * windowMs;
  const bucketKey = await computePrivacyBucketKey(request, scope, windowStart);

  try {
    const row = await db
      .prepare('SELECT window_start, request_count FROM rate_limits WHERE bucket_key = ? LIMIT 1')
      .bind(bucketKey)
      .first();

    if (row && Number(row.window_start) === windowStart && Number(row.request_count) >= maxMisses) {
      const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000));
      throw new ApiError(
        429,
        'RATE_LIMITED',
        'Too many invalid token requests. Please try again later.',
        { 'Retry-After': String(retryAfterSeconds) }
      );
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('Failed-token rate limit lookup error', {
      scope,
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
  }
}

export async function recordFailedTokenAttempt(env, request, scope, windowMs = 300_000, nowMs = Date.now()) {
  const db = assertD1Binding(env);
  const windowStart = Math.floor(nowMs / windowMs) * windowMs;
  const bucketKey = await computePrivacyBucketKey(request, scope, windowStart);

  const sql = `
    INSERT INTO rate_limits (bucket_key, window_start, request_count)
    VALUES (?, ?, 1)
    ON CONFLICT(bucket_key) DO UPDATE SET
      request_count = CASE
        WHEN rate_limits.window_start = excluded.window_start
          THEN rate_limits.request_count + 1
        ELSE 1
      END,
      window_start = excluded.window_start
  `;

  try {
    await db.prepare(sql).bind(bucketKey, windowStart).run();
  } catch (err) {
    console.error('Failed-token rate limit write error', {
      scope,
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
  }
}
