import { ApiError } from './errors.js';

const VALID_ALBUM_STATUSES = new Set(['draft', 'published', 'revoked']);
const ALLOWED_IMAGE_CONTENT_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
]);

const MAX_ID_LENGTH = 128;
const MAX_HASH_LENGTH = 256;
const MAX_R2_KEY_LENGTH = 512;
const MAX_FILENAME_LENGTH = 255;
const MAX_PAGE_LIMIT = 100;

export const MAX_IMAGES_PER_ALBUM = 20;
export const MAX_ALBUM_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MiB per anonymous album
export const PUBLISH_EXPIRATION_SECONDS = 3_600; // 1 Hour (starts on successful publish)
export const DRAFT_UPLOAD_TTL_SECONDS = 3_600; // 1 Hour draft upload capability window

function assertNonEmptyString(value, fieldName, maxLength = 256) {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'INVALID_INPUT', `${fieldName} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new ApiError(400, 'INVALID_INPUT', `${fieldName} length must be between 1 and ${maxLength} characters.`);
  }
  return trimmed;
}

function assertOptionalHash(value) {
  if (value === undefined || value === null) return null;
  return assertNonEmptyString(value, 'shareTokenHash', MAX_HASH_LENGTH);
}

function assertValidStatus(status) {
  if (typeof status !== 'string' || !VALID_ALBUM_STATUSES.has(status)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Album status must be draft, published, or revoked.');
  }
  return status;
}

function assertValidContentType(contentType) {
  if (typeof contentType !== 'string' || !ALLOWED_IMAGE_CONTENT_TYPES.has(contentType)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Unsupported image contentType.');
  }
  return contentType;
}

function assertValidSizeBytes(sizeBytes) {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new ApiError(400, 'INVALID_INPUT', 'sizeBytes must be a positive integer.');
  }
  return sizeBytes;
}

function assertValidPosition(position) {
  if (!Number.isSafeInteger(position) || position < 0) {
    throw new ApiError(400, 'INVALID_INPUT', 'position must be a non-negative integer.');
  }
  return position;
}

function assertValidTimestamp(value, fieldName = 'timestamp') {
  if (value === undefined || value === null) {
    return new Date().toISOString();
  }
  if (typeof value !== 'string' || !value.endsWith('Z') || Number.isNaN(Date.parse(value))) {
    throw new ApiError(400, 'INVALID_INPUT', `${fieldName} must be a valid UTC ISO-8601 timestamp.`);
  }
  return value;
}

function assertPagination(limit = 20, offset = 0) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new ApiError(400, 'INVALID_INPUT', `limit must be an integer between 1 and ${MAX_PAGE_LIMIT}.`);
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new ApiError(400, 'INVALID_INPUT', 'offset must be a non-negative integer.');
  }
  return { limit, offset };
}

function mapAlbumRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    ownerId: row.owner_id ?? null,
    uploadTokenHash: row.upload_token_hash ?? null,
    uploadTokenExpiresAt: row.upload_token_expires_at ?? null,
    shareTokenHash: row.share_token_hash ?? null,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at ?? null,
    expiresAt: row.expires_at ?? null,
    revokedAt: row.revoked_at ?? null
  };
}

function mapAlbumImageRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    albumId: row.album_id,
    position: row.position,
    r2Key: row.r2_key,
    originalFilename: row.original_filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at
  };
}

function mapDatabaseException(err, operationName) {
  if (err instanceof ApiError) return err;

  const rawMessage = typeof err?.message === 'string' ? err.message : '';

  console.error('D1 operation error', {
    operation: operationName,
    errorName: typeof err?.name === 'string' ? err.name : 'Error'
  });

  if (rawMessage.includes('UNIQUE constraint failed')) {
    return new ApiError(409, 'DATABASE_CONFLICT', 'A record with the same unique key already exists.');
  }
  if (rawMessage.includes('FOREIGN KEY constraint failed')) {
    return new ApiError(404, 'ALBUM_NOT_FOUND', 'Referenced album does not exist.');
  }
  if (rawMessage.includes('CHECK constraint failed')) {
    return new ApiError(400, 'INVALID_DATABASE_INPUT', 'Provided data violates database constraints.');
  }

  return new ApiError(500, 'DATABASE_ERROR', 'Database operation failed.');
}

async function executeD1(operationName, task) {
  try {
    return await task();
  } catch (err) {
    throw mapDatabaseException(err, operationName);
  }
}

export function assertD1Binding(env) {
  const db = env && typeof env === 'object' ? env.VAULT_DB : null;
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
    throw new ApiError(503, 'DATABASE_UNAVAILABLE', 'Database service is not configured.');
  }
  return db;
}

// --- Step 3.1 Owner-scoped helpers preserved for backward test compatibility ---

export async function createAlbum(env, {
  id,
  ownerId,
  shareTokenHash = null,
  status = 'draft',
  now
} = {}) {
  const db = assertD1Binding(env);
  const albumId = assertNonEmptyString(id, 'id', MAX_ID_LENGTH);
  const cleanOwnerId = assertNonEmptyString(ownerId, 'ownerId', MAX_ID_LENGTH);
  const cleanStatus = assertValidStatus(status);
  const cleanHash = assertOptionalHash(shareTokenHash);
  const timestamp = assertValidTimestamp(now, 'now');

  if (cleanStatus === 'published' && !cleanHash) {
    throw new ApiError(400, 'INVALID_INPUT', 'Published album requires shareTokenHash.');
  }

  const persistedHash = cleanStatus === 'revoked' ? null : cleanHash;
  const publishedAt = cleanStatus === 'published' ? timestamp : null;
  const revokedAt = cleanStatus === 'revoked' ? timestamp : null;

  const sql = `
    INSERT INTO albums (
      id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
  `;

  const row = await executeD1('createAlbum', () =>
    db
      .prepare(sql)
      .bind(albumId, cleanOwnerId, persistedHash, cleanStatus, timestamp, timestamp, publishedAt, revokedAt)
      .first()
  );

  return mapAlbumRow(row);
}

export async function getAlbumById(env, albumId) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);

  const sql = `
    SELECT id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
    FROM albums
    WHERE id = ?
    LIMIT 1
  `;

  const row = await executeD1('getAlbumById', () => db.prepare(sql).bind(cleanId).first());
  return mapAlbumRow(row);
}

export async function getAlbumByShareTokenHash(env, shareTokenHash) {
  const db = assertD1Binding(env);
  const cleanHash = assertNonEmptyString(shareTokenHash, 'shareTokenHash', MAX_HASH_LENGTH);

  const sql = `
    SELECT id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
    FROM albums
    WHERE share_token_hash = ?
      AND status = 'published'
      AND revoked_at IS NULL
    LIMIT 1
  `;

  const row = await executeD1('getAlbumByShareTokenHash', () => db.prepare(sql).bind(cleanHash).first());
  return mapAlbumRow(row);
}

export async function listAlbumsByOwner(env, ownerId, { limit = 20, offset = 0, status = null } = {}) {
  const db = assertD1Binding(env);
  const cleanOwnerId = assertNonEmptyString(ownerId, 'ownerId', MAX_ID_LENGTH);
  const page = assertPagination(limit, offset);

  if (status !== null && status !== undefined) {
    const cleanStatus = assertValidStatus(status);
    const sql = `
      SELECT id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
      FROM albums
      WHERE owner_id = ? AND status = ?
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `;
    const res = await executeD1('listAlbumsByOwnerAndStatus', () =>
      db.prepare(sql).bind(cleanOwnerId, cleanStatus, page.limit, page.offset).all()
    );
    return (res?.results || []).map(mapAlbumRow);
  }

  const sql = `
    SELECT id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
    FROM albums
    WHERE owner_id = ?
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `;
  const res = await executeD1('listAlbumsByOwner', () =>
    db.prepare(sql).bind(cleanOwnerId, page.limit, page.offset).all()
  );
  return (res?.results || []).map(mapAlbumRow);
}

export async function updateAlbumStatus(env, {
  albumId,
  ownerId,
  status,
  shareTokenHash = null,
  now
} = {}) {
  const db = assertD1Binding(env);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);
  const cleanOwnerId = assertNonEmptyString(ownerId, 'ownerId', MAX_ID_LENGTH);
  const cleanStatus = assertValidStatus(status);
  const cleanHash = assertOptionalHash(shareTokenHash);
  const timestamp = assertValidTimestamp(now, 'now');

  if (cleanStatus === 'published' && !cleanHash) {
    throw new ApiError(400, 'INVALID_INPUT', 'Publishing an album requires shareTokenHash.');
  }

  let sql;
  let bindings;

  if (cleanStatus === 'published') {
    sql = `
      UPDATE albums
      SET status = ?, share_token_hash = ?, updated_at = ?, published_at = ?, revoked_at = NULL
      WHERE id = ? AND owner_id = ?
      RETURNING id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
    `;
    bindings = ['published', cleanHash, timestamp, timestamp, cleanAlbumId, cleanOwnerId];
  } else if (cleanStatus === 'revoked') {
    sql = `
      UPDATE albums
      SET status = ?, share_token_hash = NULL, updated_at = ?, revoked_at = ?
      WHERE id = ? AND owner_id = ?
      RETURNING id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
    `;
    bindings = ['revoked', timestamp, timestamp, cleanAlbumId, cleanOwnerId];
  } else {
    sql = `
      UPDATE albums
      SET status = ?, share_token_hash = ?, updated_at = ?, published_at = NULL, revoked_at = NULL
      WHERE id = ? AND owner_id = ?
      RETURNING id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
    `;
    bindings = ['draft', cleanHash, timestamp, cleanAlbumId, cleanOwnerId];
  }

  const row = await executeD1('updateAlbumStatus', () => db.prepare(sql).bind(...bindings).first());
  return mapAlbumRow(row);
}

export async function deleteAlbumById(env, { albumId, ownerId } = {}) {
  const db = assertD1Binding(env);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);
  const cleanOwnerId = assertNonEmptyString(ownerId, 'ownerId', MAX_ID_LENGTH);

  const sql = `
    DELETE FROM albums
    WHERE id = ? AND owner_id = ?
  `;

  const res = await executeD1('deleteAlbumById', () => db.prepare(sql).bind(cleanAlbumId, cleanOwnerId).run());
  return { deleted: (res?.meta?.changes || 0) > 0 };
}

export async function addAlbumImage(env, {
  id,
  albumId,
  position,
  r2Key,
  originalFilename,
  contentType,
  sizeBytes,
  now
} = {}) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(id, 'id', MAX_ID_LENGTH);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);
  const cleanR2Key = assertNonEmptyString(r2Key, 'r2Key', MAX_R2_KEY_LENGTH);
  const cleanFilename = assertNonEmptyString(originalFilename, 'originalFilename', MAX_FILENAME_LENGTH);
  const cleanContentType = assertValidContentType(contentType);
  const cleanSizeBytes = assertValidSizeBytes(sizeBytes);
  const timestamp = assertValidTimestamp(now, 'now');

  if (position !== undefined && position !== null) {
    const cleanPosition = assertValidPosition(position);
    const sql = `
      INSERT INTO album_images (
        id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
    `;
    const row = await executeD1('addAlbumImage', () =>
      db
        .prepare(sql)
        .bind(cleanId, cleanAlbumId, cleanPosition, cleanR2Key, cleanFilename, cleanContentType, cleanSizeBytes, timestamp)
        .first()
    );
    return mapAlbumImageRow(row);
  }

  const sql = `
    INSERT INTO album_images (
      id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
    ) VALUES (
      ?, ?, COALESCE((SELECT MAX(position) + 1 FROM album_images WHERE album_id = ?), 0), ?, ?, ?, ?, ?
    )
    RETURNING id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
  `;

  const row = await executeD1('addAlbumImageAutoPosition', () =>
    db
      .prepare(sql)
      .bind(cleanId, cleanAlbumId, cleanAlbumId, cleanR2Key, cleanFilename, cleanContentType, cleanSizeBytes, timestamp)
      .first()
  );
  return mapAlbumImageRow(row);
}

export async function addDraftAlbumImage(env, {
  id,
  albumId,
  ownerId,
  r2Key,
  originalFilename,
  contentType,
  sizeBytes,
  now
} = {}) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(id, 'id', MAX_ID_LENGTH);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);
  const cleanOwnerId = assertNonEmptyString(ownerId, 'ownerId', MAX_ID_LENGTH);
  const cleanR2Key = assertNonEmptyString(r2Key, 'r2Key', MAX_R2_KEY_LENGTH);
  const cleanFilename = assertNonEmptyString(originalFilename, 'originalFilename', MAX_FILENAME_LENGTH);
  const cleanContentType = assertValidContentType(contentType);
  const cleanSizeBytes = assertValidSizeBytes(sizeBytes);
  const timestamp = assertValidTimestamp(now, 'now');

  const sql = `
    INSERT INTO album_images (
      id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
    )
    SELECT
      ?, ?, COALESCE((SELECT MAX(position) + 1 FROM album_images WHERE album_id = ?), 0), ?, ?, ?, ?, ?
    FROM albums
    WHERE id = ? AND owner_id = ? AND status = 'draft'
    RETURNING id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
  `;

  const row = await executeD1('addDraftAlbumImage', () =>
    db
      .prepare(sql)
      .bind(
        cleanId,
        cleanAlbumId,
        cleanAlbumId,
        cleanR2Key,
        cleanFilename,
        cleanContentType,
        cleanSizeBytes,
        timestamp,
        cleanAlbumId,
        cleanOwnerId
      )
      .first()
  );
  return mapAlbumImageRow(row);
}

export async function listAlbumImages(env, albumId) {
  const db = assertD1Binding(env);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);

  const sql = `
    SELECT id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
    FROM album_images
    WHERE album_id = ?
    ORDER BY position ASC, created_at ASC
  `;

  const res = await executeD1('listAlbumImages', () => db.prepare(sql).bind(cleanAlbumId).all());
  return (res?.results || []).map(mapAlbumImageRow);
}

export async function getAlbumWithImages(env, albumId) {
  const db = assertD1Binding(env);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);

  const albumSql = `
    SELECT id, owner_id, share_token_hash, status, created_at, updated_at, published_at, revoked_at
    FROM albums
    WHERE id = ?
    LIMIT 1
  `;
  const imagesSql = `
    SELECT id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
    FROM album_images
    WHERE album_id = ?
    ORDER BY position ASC, created_at ASC
  `;

  const [albumResult, imagesResult] = await executeD1('getAlbumWithImages', () =>
    db.batch([
      db.prepare(albumSql).bind(cleanAlbumId),
      db.prepare(imagesSql).bind(cleanAlbumId)
    ])
  );

  const albumRow = albumResult?.results?.[0] || null;
  if (!albumRow) return null;

  return {
    ...mapAlbumRow(albumRow),
    images: (imagesResult?.results || []).map(mapAlbumImageRow)
  };
}

export async function deleteAlbumImageById(env, { imageId, albumId } = {}) {
  const db = assertD1Binding(env);
  const cleanImageId = assertNonEmptyString(imageId, 'imageId', MAX_ID_LENGTH);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);

  const sql = `
    DELETE FROM album_images
    WHERE id = ? AND album_id = ?
  `;

  const res = await executeD1('deleteAlbumImageById', () =>
    db.prepare(sql).bind(cleanImageId, cleanAlbumId).run()
  );
  return { deleted: (res?.meta?.changes || 0) > 0 };
}

// --- Step 3.4 Anonymous Capability, 1h Expiration & Public Share Helpers ---

export async function createAnonymousAlbum(env, {
  id,
  uploadTokenHash,
  nowMs = Date.now()
} = {}) {
  const db = assertD1Binding(env);
  const albumId = assertNonEmptyString(id, 'id', MAX_ID_LENGTH);
  const cleanUploadHash = assertNonEmptyString(uploadTokenHash, 'uploadTokenHash', MAX_HASH_LENGTH);

  const createdAt = new Date(nowMs).toISOString();
  const uploadTokenExpiresAt = new Date(nowMs + DRAFT_UPLOAD_TTL_SECONDS * 1000).toISOString();

  const sql = `
    INSERT INTO albums (
      id, owner_id, upload_token_hash, upload_token_expires_at,
      share_token_hash, status, created_at, updated_at, published_at, expires_at, revoked_at
    ) VALUES (?, NULL, ?, ?, NULL, 'draft', ?, ?, NULL, NULL, NULL)
    RETURNING
      id, owner_id, upload_token_hash, upload_token_expires_at,
      share_token_hash, status, created_at, updated_at, published_at, expires_at, revoked_at
  `;

  const row = await executeD1('createAnonymousAlbum', () =>
    db.prepare(sql).bind(albumId, cleanUploadHash, uploadTokenExpiresAt, createdAt, createdAt).first()
  );

  return mapAlbumRow(row);
}

export async function getAlbumForCapabilityCheck(env, albumId) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);

  const sql = `
    SELECT
      id, owner_id, upload_token_hash, upload_token_expires_at,
      share_token_hash, status, created_at, updated_at, published_at, expires_at, revoked_at
    FROM albums
    WHERE id = ?
    LIMIT 1
  `;

  const row = await executeD1('getAlbumForCapabilityCheck', () => db.prepare(sql).bind(cleanId).first());
  return mapAlbumRow(row);
}

export async function getAlbumUploadStats(env, albumId) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);

  const sql = `
    SELECT COUNT(*) AS image_count, COALESCE(SUM(size_bytes), 0) AS total_bytes
    FROM album_images
    WHERE album_id = ?
  `;

  const row = await executeD1('getAlbumUploadStats', () => db.prepare(sql).bind(cleanId).first());
  return {
    imageCount: Number(row?.image_count || 0),
    totalBytes: Number(row?.total_bytes || 0)
  };
}

export async function addDraftAlbumImageWithToken(env, {
  id,
  albumId,
  uploadTokenHash,
  r2Key,
  originalFilename,
  contentType,
  sizeBytes,
  now
} = {}) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(id, 'id', MAX_ID_LENGTH);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);
  const cleanUploadHash = assertNonEmptyString(uploadTokenHash, 'uploadTokenHash', MAX_HASH_LENGTH);
  const cleanR2Key = assertNonEmptyString(r2Key, 'r2Key', MAX_R2_KEY_LENGTH);
  const cleanFilename = assertNonEmptyString(originalFilename, 'originalFilename', MAX_FILENAME_LENGTH);
  const cleanContentType = assertValidContentType(contentType);
  const cleanSizeBytes = assertValidSizeBytes(sizeBytes);
  const timestamp = assertValidTimestamp(now, 'now');

  const sql = `
    INSERT INTO album_images (
      id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
    )
    SELECT
      ?, ?, COALESCE((SELECT MAX(position) + 1 FROM album_images WHERE album_id = ?), 0), ?, ?, ?, ?, ?
    FROM albums
    WHERE id = ?
      AND upload_token_hash = ?
      AND status = 'draft'
      AND (upload_token_expires_at IS NULL OR upload_token_expires_at > ?)
      AND (SELECT COUNT(*) FROM album_images WHERE album_id = ?) < ?
      AND (COALESCE((SELECT SUM(size_bytes) FROM album_images WHERE album_id = ?), 0) + ?) <= ?
    RETURNING id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
  `;

  const row = await executeD1('addDraftAlbumImageWithToken', () =>
    db
      .prepare(sql)
      .bind(
        cleanId,
        cleanAlbumId,
        cleanAlbumId,
        cleanR2Key,
        cleanFilename,
        cleanContentType,
        cleanSizeBytes,
        timestamp,
        cleanAlbumId,
        cleanUploadHash,
        timestamp,
        cleanAlbumId,
        MAX_IMAGES_PER_ALBUM,
        cleanAlbumId,
        cleanSizeBytes,
        MAX_ALBUM_TOTAL_BYTES
      )
      .first()
  );

  return mapAlbumImageRow(row);
}

export async function publishAnonymousAlbum(env, {
  albumId,
  uploadTokenHash,
  shareTokenHash,
  nowMs = Date.now()
} = {}) {
  const db = assertD1Binding(env);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);
  const cleanUploadHash = assertNonEmptyString(uploadTokenHash, 'uploadTokenHash', MAX_HASH_LENGTH);
  const cleanShareHash = assertNonEmptyString(shareTokenHash, 'shareTokenHash', MAX_HASH_LENGTH);

  const publishedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + PUBLISH_EXPIRATION_SECONDS * 1000).toISOString();

  const sql = `
    UPDATE albums
    SET
      status = 'published',
      share_token_hash = ?,
      upload_token_hash = NULL,
      updated_at = ?,
      published_at = ?,
      expires_at = ?,
      revoked_at = NULL
    WHERE id = ?
      AND upload_token_hash = ?
      AND status = 'draft'
      AND (upload_token_expires_at IS NULL OR upload_token_expires_at > ?)
    RETURNING
      id, owner_id, upload_token_hash, upload_token_expires_at,
      share_token_hash, status, created_at, updated_at, published_at, expires_at, revoked_at
  `;

  const row = await executeD1('publishAnonymousAlbum', () =>
    db
      .prepare(sql)
      .bind(
        cleanShareHash,
        publishedAt,
        publishedAt,
        expiresAt,
        cleanAlbumId,
        cleanUploadHash,
        publishedAt
      )
      .first()
  );

  return mapAlbumRow(row);
}

export async function getShareableAlbumByTokenHash(env, shareTokenHash) {
  const db = assertD1Binding(env);
  const cleanHash = assertNonEmptyString(shareTokenHash, 'shareTokenHash', MAX_HASH_LENGTH);

  const sql = `
    SELECT
      id, owner_id, share_token_hash, status, created_at, updated_at, published_at, expires_at, revoked_at
    FROM albums
    WHERE share_token_hash = ?
    LIMIT 1
  `;

  const row = await executeD1('getShareableAlbumByTokenHash', () => db.prepare(sql).bind(cleanHash).first());
  return mapAlbumRow(row);
}

export async function getAlbumImageByIdAndAlbum(env, { imageId, albumId } = {}) {
  const db = assertD1Binding(env);
  const cleanImageId = assertNonEmptyString(imageId, 'imageId', MAX_ID_LENGTH);
  const cleanAlbumId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);

  const sql = `
    SELECT id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
    FROM album_images
    WHERE id = ? AND album_id = ?
    LIMIT 1
  `;

  const row = await executeD1('getAlbumImageByIdAndAlbum', () =>
    db.prepare(sql).bind(cleanImageId, cleanAlbumId).first()
  );
  return mapAlbumImageRow(row);
}

// --- Admin Management Queries (Protected by Server-Side Admin Session) ---

export async function getAdminOverviewStats(env, nowMs = Date.now()) {
  const db = assertD1Binding(env);
  const nowIso = new Date(nowMs).toISOString();
  const oneHourAgoIso = new Date(nowMs - 3_600_000).toISOString();

  const albumSql = `
    SELECT
      COUNT(*) AS total_albums,
      COALESCE(SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END), 0) AS draft_albums,
      COALESCE(SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END), 0) AS published_albums,
      COALESCE(SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END), 0) AS revoked_albums,
      COALESCE(SUM(CASE WHEN status = 'published' AND expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired_pending_cleanup,
      COALESCE(SUM(CASE WHEN cleanup_status = 'failed' THEN 1 ELSE 0 END), 0) AS cleanup_failed_albums
    FROM albums
  `;

  const imagesSql = `
    SELECT
      COUNT(*) AS total_images,
      COALESCE(SUM(size_bytes), 0) AS total_stored_bytes
    FROM album_images
  `;

  const usageSql = `
    SELECT COALESCE(SUM(size_bytes), 0) AS hourly_window_bytes
    FROM upload_usage_events
    WHERE created_at > ?
  `;

  const [albumRes, imagesRes, usageRes] = await executeD1('getAdminOverviewStats', () =>
    db.batch([
      db.prepare(albumSql).bind(nowIso),
      db.prepare(imagesSql),
      db.prepare(usageSql).bind(oneHourAgoIso)
    ])
  );

  const albumRow = albumRes?.results?.[0] || {};
  const imageRow = imagesRes?.results?.[0] || {};
  const usageRow = usageRes?.results?.[0] || {};

  return {
    totalAlbums: Number(albumRow.total_albums || 0),
    draftAlbums: Number(albumRow.draft_albums || 0),
    publishedAlbums: Number(albumRow.published_albums || 0),
    revokedAlbums: Number(albumRow.revoked_albums || 0),
    expiredPendingCleanupAlbums: Number(albumRow.expired_pending_cleanup || 0),
    cleanupFailedAlbums: Number(albumRow.cleanup_failed_albums || 0),
    totalImages: Number(imageRow.total_images || 0),
    totalStoredBytes: Number(imageRow.total_stored_bytes || 0),
    hourlyWindowBytes: Number(usageRow.hourly_window_bytes || 0),
    serverTimeUtc: nowIso
  };
}

export async function listAllAlbumsForAdmin(env, {
  limit = 50,
  offset = 0,
  status = null,
  nowMs = Date.now()
} = {}) {
  const db = assertD1Binding(env);
  const page = assertPagination(limit, offset);
  const nowIso = new Date(nowMs).toISOString();

  const whereClause = status !== null && status !== undefined
    ? 'WHERE a.status = ?'
    : '';

  const sql = `
    SELECT
      a.id,
      a.status,
      a.created_at,
      a.updated_at,
      a.published_at,
      a.expires_at,
      a.revoked_at,
      a.cleanup_status,
      a.cleanup_attempts,
      a.cleanup_lock_until,
      a.last_cleanup_error,
      COUNT(i.id) AS image_count,
      COALESCE(SUM(i.size_bytes), 0) AS total_bytes
    FROM albums a
    LEFT JOIN album_images i ON i.album_id = a.id
    ${whereClause}
    GROUP BY a.id
    ORDER BY a.created_at DESC
    LIMIT ? OFFSET ?
  `;

  const bindings = status !== null && status !== undefined
    ? [assertValidStatus(status), page.limit, page.offset]
    : [page.limit, page.offset];

  const res = await executeD1('listAllAlbumsForAdmin', () => db.prepare(sql).bind(...bindings).all());

  return (res?.results || []).map((row) => ({
    id: row.id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at ?? null,
    expiresAt: row.expires_at ?? null,
    revokedAt: row.revoked_at ?? null,
    isExpired: Boolean(row.expires_at && row.expires_at <= nowIso),
    cleanupStatus: row.cleanup_status ?? 'pending',
    cleanupAttempts: Number(row.cleanup_attempts || 0),
    cleanupLockUntil: row.cleanup_lock_until ?? null,
    lastCleanupError: row.last_cleanup_error ?? null,
    imageCount: Number(row.image_count || 0),
    totalBytes: Number(row.total_bytes || 0)
  }));
}

export async function revokeAlbumAsAdmin(env, albumId, nowMs = Date.now()) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);
  const nowIso = new Date(nowMs).toISOString();

  const sql = `
    UPDATE albums
    SET
      status = 'revoked',
      share_token_hash = NULL,
      upload_token_hash = NULL,
      updated_at = ?,
      revoked_at = ?
    WHERE id = ?
    RETURNING id, status, created_at, updated_at, published_at, expires_at, revoked_at
  `;

  const row = await executeD1('revokeAlbumAsAdmin', () =>
    db.prepare(sql).bind(nowIso, nowIso, cleanId).first()
  );

  return row ? mapAlbumRow(row) : null;
}

export async function deleteAlbumRecordAsAdmin(env, albumId) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(albumId, 'albumId', MAX_ID_LENGTH);

  const res = await executeD1('deleteAlbumRecordAsAdmin', () =>
    db.prepare('DELETE FROM albums WHERE id = ?').bind(cleanId).run()
  );
  return { deleted: (res?.meta?.changes || 0) > 0 };
}

export async function listAllImagesForAdmin(env, {
  limit = 60,
  offset = 0,
  nowMs = Date.now()
} = {}) {
  const db = assertD1Binding(env);
  const page = assertPagination(limit, offset);
  const nowIso = new Date(nowMs).toISOString();

  const sql = `
    SELECT
      i.id,
      i.album_id,
      i.position,
      i.original_filename,
      i.content_type,
      i.size_bytes,
      i.created_at,
      a.status AS album_status,
      a.expires_at AS album_expires_at
    FROM album_images i
    INNER JOIN albums a ON a.id = i.album_id
    ORDER BY i.created_at DESC, i.position ASC
    LIMIT ? OFFSET ?
  `;

  const res = await executeD1('listAllImagesForAdmin', () =>
    db.prepare(sql).bind(page.limit, page.offset).all()
  );

  return (res?.results || []).map((row) => ({
    id: row.id,
    albumId: row.album_id,
    albumStatus: row.album_status,
    albumExpiresAt: row.album_expires_at ?? null,
    isExpired: Boolean(row.album_expires_at && row.album_expires_at <= nowIso),
    position: row.position,
    originalFilename: row.original_filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at
  }));
}

export async function getImageByIdForAdmin(env, imageId) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(imageId, 'imageId', MAX_ID_LENGTH);

  const sql = `
    SELECT id, album_id, position, r2_key, original_filename, content_type, size_bytes, created_at
    FROM album_images
    WHERE id = ?
    LIMIT 1
  `;

  const row = await executeD1('getImageByIdForAdmin', () => db.prepare(sql).bind(cleanId).first());
  return mapAlbumImageRow(row);
}

export async function deleteImageRecordAsAdmin(env, imageId) {
  const db = assertD1Binding(env);
  const cleanId = assertNonEmptyString(imageId, 'imageId', MAX_ID_LENGTH);

  const res = await executeD1('deleteImageRecordAsAdmin', () =>
    db.prepare('DELETE FROM album_images WHERE id = ?').bind(cleanId).run()
  );
  return { deleted: (res?.meta?.changes || 0) > 0 };
}
