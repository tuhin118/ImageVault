const DEFAULT_BATCH_SIZE = 10;
const LOCK_LEASE_MS = 4 * 60 * 1000; // 4 minutes lease (< 5 min Cron interval)
const RETRY_PROMOTION_AGE_MS = 5 * 60 * 1000; // Promote failed/stale processing retries waiting >= 5 min
const RATE_LIMIT_RETENTION_MS = 60 * 60 * 1000; // 1 hour retention

function assertWorkerBindings(env) {
  const db = env?.VAULT_DB;
  const bucket = env?.VAULT_BUCKET;
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('Missing VAULT_DB binding.');
  }
  if (!bucket || typeof bucket.delete !== 'function') {
    throw new Error('Missing VAULT_BUCKET binding.');
  }
  return { db, bucket };
}

async function claimSingleSlotFairly(db, { nowIso, lockUntilIso, promoteCutoffIso }) {
  const sql = `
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
        AND cleanup_status IN ('pending', 'failed', 'processing')
      ORDER BY
        CASE
          WHEN cleanup_status IN ('failed', 'processing') AND cleanup_attempts > 0 AND updated_at <= ? THEN 0
          WHEN cleanup_attempts = 0 THEN 1
          ELSE 2
        END ASC,
        cleanup_attempts ASC,
        CASE
          WHEN cleanup_attempts > 0 THEN updated_at
          ELSE ''
        END ASC,
        expires_at ASC
      LIMIT 1
    )
    AND (cleanup_lock_until IS NULL OR cleanup_lock_until <= ?)
    RETURNING id, status, expires_at, cleanup_status, cleanup_attempts, cleanup_lock_until
  `;

  const res = await db
    .prepare(sql)
    .bind(lockUntilIso, nowIso, nowIso, nowIso, promoteCutoffIso, nowIso)
    .all();

  return res?.results || [];
}

async function claimFreshLane(db, { nowIso, lockUntilIso, limit }) {
  if (limit <= 0) return [];
  const sql = `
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
        AND cleanup_status IN ('pending', 'processing')
        AND cleanup_attempts = 0
      ORDER BY expires_at ASC
      LIMIT ?
    )
    AND (cleanup_lock_until IS NULL OR cleanup_lock_until <= ?)
    RETURNING id, status, expires_at, cleanup_status, cleanup_attempts, cleanup_lock_until
  `;

  const res = await db
    .prepare(sql)
    .bind(lockUntilIso, nowIso, nowIso, nowIso, limit, nowIso)
    .all();

  return res?.results || [];
}

async function claimRetryLane(db, { nowIso, lockUntilIso, limit }) {
  if (limit <= 0) return [];
  const sql = `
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
        AND cleanup_status IN ('pending', 'failed', 'processing')
        AND cleanup_attempts > 0
      ORDER BY cleanup_attempts ASC, updated_at ASC, expires_at ASC
      LIMIT ?
    )
    AND (cleanup_lock_until IS NULL OR cleanup_lock_until <= ?)
    RETURNING id, status, expires_at, cleanup_status, cleanup_attempts, cleanup_lock_until
  `;

  const res = await db
    .prepare(sql)
    .bind(lockUntilIso, nowIso, nowIso, nowIso, limit, nowIso)
    .all();

  return res?.results || [];
}

export async function claimExpiredAlbums(db, {
  nowMs = Date.now(),
  batchSize = DEFAULT_BATCH_SIZE
} = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    return [];
  }

  const nowIso = new Date(nowMs).toISOString();
  const lockUntilIso = new Date(nowMs + LOCK_LEASE_MS).toISOString();
  const promoteCutoffIso = new Date(nowMs - RETRY_PROMOTION_AGE_MS).toISOString();

  if (batchSize === 1) {
    return claimSingleSlotFairly(db, { nowIso, lockUntilIso, promoteCutoffIso });
  }

  const retryQuota = Math.max(1, Math.floor(batchSize / 4));
  const freshQuota = batchSize - retryQuota;

  const freshClaimed = await claimFreshLane(db, {
    nowIso,
    lockUntilIso,
    limit: freshQuota
  });

  const remainingForRetry = batchSize - freshClaimed.length;
  const retryClaimed = await claimRetryLane(db, {
    nowIso,
    lockUntilIso,
    limit: remainingForRetry
  });

  const remainingForRollover = batchSize - freshClaimed.length - retryClaimed.length;
  const rolloverFresh = await claimFreshLane(db, {
    nowIso,
    lockUntilIso,
    limit: remainingForRollover
  });

  return [...freshClaimed, ...retryClaimed, ...rolloverFresh];
}

export async function runCleanupBatch(env, {
  nowMs = Date.now(),
  batchSize = DEFAULT_BATCH_SIZE
} = {}) {
  const { db, bucket } = assertWorkerBindings(env);
  const nowIso = new Date(nowMs).toISOString();

  const claimed = await claimExpiredAlbums(db, { nowMs, batchSize });
  const summary = {
    claimedCount: claimed.length,
    deletedAlbums: 0,
    failedAlbums: 0,
    deletedObjects: 0
  };

  for (const album of claimed) {
    const imgRes = await db
      .prepare('SELECT id, r2_key FROM album_images WHERE album_id = ? ORDER BY position ASC')
      .bind(album.id)
      .all();

    const images = imgRes?.results || [];
    let failedDeletes = 0;

    for (const img of images) {
      try {
        await bucket.delete(img.r2_key);
        summary.deletedObjects++;
      } catch (err) {
        failedDeletes++;
        console.error('Cleanup R2 delete failed', {
          albumId: album.id,
          errorName: typeof err?.name === 'string' ? err.name : 'Error'
        });
      }
    }

    if (failedDeletes === 0) {
      await db.prepare('DELETE FROM albums WHERE id = ?').bind(album.id).run();
      summary.deletedAlbums++;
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
      summary.failedAlbums++;
    }
  }

  try {
    const retentionCutoffMs = nowMs - RATE_LIMIT_RETENTION_MS;
    await db
      .prepare('DELETE FROM rate_limits WHERE window_start < ?')
      .bind(retentionCutoffMs)
      .run();
  } catch (err) {
    console.error('Rate limit prune error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
  }

  // Prune expired hourly usage events (> 1h) and expired/revoked admin sessions
  try {
    const usageCutoffIso = new Date(nowMs - RATE_LIMIT_RETENTION_MS).toISOString();
    await db
      .prepare('DELETE FROM upload_usage_events WHERE created_at <= ?')
      .bind(usageCutoffIso)
      .run();
  } catch (err) {
    console.error('Usage ledger prune error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
  }

  try {
    await db
      .prepare('DELETE FROM admin_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL')
      .bind(nowIso)
      .run();
  } catch (err) {
    console.error('Admin session prune error', {
      errorName: typeof err?.name === 'string' ? err.name : 'Error'
    });
  }

  return summary;
}

export default {
  async scheduled(controller, env, ctx) {
    const nowMs = typeof controller?.scheduledTime === 'number'
      ? controller.scheduledTime
      : Date.now();

    ctx.waitUntil(
      runCleanupBatch(env, { nowMs }).catch((err) => {
        console.error('Scheduled cleanup batch failed', {
          errorName: typeof err?.name === 'string' ? err.name : 'Error'
        });
      })
    );
  }
};
