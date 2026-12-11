import { ApiError } from './errors.js';
import { assertD1Binding } from './database.js';

export const HOURLY_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024; // 100 MB (104,857,600 bytes)
export const HOURLY_USAGE_WINDOW_SECONDS = 3_600; // 1 Hour rolling window

function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (typeof cfIp === 'string' && cfIp.trim().length > 0) {
    return cfIp.trim();
  }
  return 'unknown';
}

export async function computeUsageActorHash(request) {
  const ip = getClientIp(request);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`usage_v1|${ip}`)
  );
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function getHourlyUsage(env, request, nowMs = Date.now()) {
  const db = assertD1Binding(env);
  const actorHash = await computeUsageActorHash(request);
  const cutoffIso = new Date(nowMs - HOURLY_USAGE_WINDOW_SECONDS * 1000).toISOString();

  // Count non-expired uploads within the rolling 1-hour server window
  const sql = `
    SELECT
      COALESCE(SUM(u.size_bytes), 0) AS used_bytes,
      MIN(u.created_at) AS oldest_at
    FROM upload_usage_events u
    LEFT JOIN albums a ON a.id = u.album_id
    WHERE u.actor_hash = ?
      AND u.created_at > ?
      AND (a.id IS NULL OR (a.status != 'revoked' AND (a.expires_at IS NULL OR a.expires_at > ?)))
  `;

  let row;
  try {
    const nowIso = new Date(nowMs).toISOString();
    row = await db.prepare(sql).bind(actorHash, cutoffIso, nowIso).first();
  } catch (err) {
    console.error('Hourly usage query error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
    throw new ApiError(500, 'DATABASE_ERROR', 'Unable to calculate hourly upload usage.');
  }

  const usedBytes = Math.max(0, Number(row?.used_bytes || 0));
  const remainingBytes = Math.max(0, HOURLY_UPLOAD_LIMIT_BYTES - usedBytes);
  const windowResetAt = row?.oldest_at
    ? new Date(Date.parse(row.oldest_at) + HOURLY_USAGE_WINDOW_SECONDS * 1000).toISOString()
    : null;

  return {
    usedBytes,
    limitBytes: HOURLY_UPLOAD_LIMIT_BYTES,
    remainingBytes,
    windowSeconds: HOURLY_USAGE_WINDOW_SECONDS,
    windowResetAt
  };
}

export async function recordHourlyUploadUsage(env, {
  id,
  actorHash,
  albumId,
  imageId,
  sizeBytes,
  nowMs = Date.now()
}) {
  const db = assertD1Binding(env);
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - HOURLY_USAGE_WINDOW_SECONDS * 1000).toISOString();

  // Atomic capacity check + insert prevents concurrent uploads from exceeding 100 MB/hour
  const sql = `
    INSERT INTO upload_usage_events (
      id, actor_hash, album_id, image_id, size_bytes, created_at
    )
    SELECT ?, ?, ?, ?, ?, ?
    WHERE (
      COALESCE((
        SELECT SUM(u.size_bytes)
        FROM upload_usage_events u
        LEFT JOIN albums a ON a.id = u.album_id
        WHERE u.actor_hash = ?
          AND u.created_at > ?
          AND (a.id IS NULL OR (a.status != 'revoked' AND (a.expires_at IS NULL OR a.expires_at > ?)))
      ), 0) + ?
    ) <= ?
    RETURNING id, size_bytes, created_at
  `;

  try {
    return await db
      .prepare(sql)
      .bind(
        id,
        actorHash,
        albumId,
        imageId,
        sizeBytes,
        nowIso,
        actorHash,
        cutoffIso,
        nowIso,
        sizeBytes,
        HOURLY_UPLOAD_LIMIT_BYTES
      )
      .first();
  } catch (err) {
    console.error('Hourly usage insert error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
    throw new ApiError(500, 'DATABASE_ERROR', 'Unable to update hourly upload usage.');
  }
}

export async function removeUsageForImage(env, imageId) {
  const db = assertD1Binding(env);
  try {
    await db.prepare('DELETE FROM upload_usage_events WHERE image_id = ?').bind(imageId).run();
  } catch (err) {
    console.error('Hourly usage image cleanup error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
  }
}

export async function removeUsageForAlbum(env, albumId) {
  const db = assertD1Binding(env);
  try {
    await db.prepare('DELETE FROM upload_usage_events WHERE album_id = ?').bind(albumId).run();
  } catch (err) {
    console.error('Hourly usage album cleanup error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
  }
}
