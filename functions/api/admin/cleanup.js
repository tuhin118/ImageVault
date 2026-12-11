import { createSuccessResponse } from '../_lib/response.js';
import { assertD1Binding } from '../_lib/database.js';
import { assertR2Binding, deleteObject } from '../_lib/storage.js';
import { requireAdminSession } from '../_lib/admin-auth.js';
import { assertAllowedMethods, validateQueryParams } from '../_lib/validation.js';

const LOCK_LEASE_MS = 4 * 60 * 1000;
const BATCH_SIZE = 20;

export async function onRequest(context) {
  const { request, env, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['POST']);
  validateQueryParams(new URL(request.url), []);
  const db = assertD1Binding(env);
  assertR2Binding(env);

  await requireAdminSession(context);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const lockUntilIso = new Date(nowMs + LOCK_LEASE_MS).toISOString();

  // Atomically claim expired published albums not actively locked
  const claimRes = await db
    .prepare(`
      UPDATE albums
      SET
        cleanup_status = 'processing',
        cleanup_lock_until = ?,
        cleanup_attempts = cleanup_attempts + 1,
        updated_at = ?
      WHERE id IN (
        SELECT id
        FROM albums
        WHERE status = 'published'
          AND expires_at IS NOT NULL
          AND expires_at <= ?
          AND (cleanup_lock_until IS NULL OR cleanup_lock_until <= ?)
        ORDER BY expires_at ASC
        LIMIT ?
      )
      AND (cleanup_lock_until IS NULL OR cleanup_lock_until <= ?)
      RETURNING id
    `)
    .bind(lockUntilIso, nowIso, nowIso, nowIso, BATCH_SIZE, nowIso)
    .all();

  const claimed = claimRes?.results || [];
  let deletedAlbums = 0;
  let failedAlbums = 0;
  let deletedObjects = 0;

  for (const album of claimed) {
    const imgRes = await db
      .prepare('SELECT id, r2_key FROM album_images WHERE album_id = ? ORDER BY position ASC')
      .bind(album.id)
      .all();

    const images = imgRes?.results || [];
    let failedDeletes = 0;

    for (const img of images) {
      try {
        await deleteObject(env, img.r2_key);
        deletedObjects++;
      } catch {
        failedDeletes++;
      }
    }

    if (failedDeletes === 0) {
      await db.prepare('DELETE FROM albums WHERE id = ?').bind(album.id).run();
      deletedAlbums++;
    } else {
      await db
        .prepare(`
          UPDATE albums
          SET
            cleanup_status = 'failed',
            cleanup_lock_until = NULL,
            last_cleanup_error = 'R2_DELETE_FAILED',
            updated_at = ?
          WHERE id = ?
        `)
        .bind(nowIso, album.id)
        .run();
      failedAlbums++;
    }
  }

  // Prune expired hourly usage events, rate-limit buckets, and expired/revoked admin sessions
  const usageCutoffIso = new Date(nowMs - 3_600_000).toISOString();
  const rateCutoffMs = nowMs - 3_600_000;

  await db.prepare('DELETE FROM upload_usage_events WHERE created_at <= ?').bind(usageCutoffIso).run();
  await db.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(rateCutoffMs).run();
  await db
    .prepare('DELETE FROM admin_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL')
    .bind(nowIso)
    .run();

  return createSuccessResponse(
    {
      claimedCount: claimed.length,
      deletedAlbums,
      failedAlbums,
      deletedObjects
    },
    {
      status: 200,
      requestId
    }
  );
}
