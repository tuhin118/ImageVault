import { ApiError } from '../../_lib/errors.js';
import { createSuccessResponse } from '../../_lib/response.js';
import { requireAuthenticatedOwner } from '../../_lib/auth.js';
import {
  assertD1Binding,
  getAlbumById,
  addDraftAlbumImage
} from '../../_lib/database.js';
import {
  assertR2Binding,
  buildAlbumObjectKey,
  putObject,
  deleteObject
} from '../../_lib/storage.js';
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

  // 1. Method & strict Fail-Closed Auth Gate before any DB/Storage access
  assertAllowedMethods(request, ['POST']);
  const { ownerId } = requireAuthenticatedOwner(context);

  const url = new URL(request.url);
  validateQueryParams(url, []);

  const albumId = typeof params?.albumId === 'string' ? params.albumId : '';
  if (!ID_SEGMENT_PATTERN.test(albumId)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid album identifier.');
  }

  // 2. Verify required D1 & R2 bindings
  assertD1Binding(env);
  assertR2Binding(env);

  // 3. Album existence, ownership (non-leaking 404), and draft-only check before buffering body
  const album = await getAlbumById(env, albumId);
  if (!album || album.ownerId !== ownerId) {
    throw new ApiError(404, 'ALBUM_NOT_FOUND', 'Album not found.');
  }
  if (album.status !== 'draft') {
    throw new ApiError(409, 'ALBUM_NOT_EDITABLE', 'Images can only be uploaded to draft albums.');
  }

  // 4. Validate MIME header, filename, preliminary Content-Length, stream bytes (<=25 MiB) & binary signature
  const declaredMime = parseAndValidateImageContentType(request);
  const originalFilename = validateUploadFilename(request);
  const { bytes, sizeBytes, contentType } = await readAndValidateImageStream(request, declaredMime);

  // 5. Server-side ID and private R2 key generation
  const imageId = generateImageId();
  const r2Key = buildAlbumObjectKey(albumId, imageId);

  // 6. Store untouched original bytes in private R2 bucket
  await putObject(env, {
    key: r2Key,
    body: bytes,
    contentType,
    sizeBytes
  });

  // 7. Insert metadata into D1 atomically; rollback R2 object if D1 write fails
  let inserted;
  try {
    inserted = await addDraftAlbumImage(env, {
      id: imageId,
      albumId,
      ownerId,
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
