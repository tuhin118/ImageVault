import { ApiError } from '../../_lib/errors.js';
import { createSuccessResponse } from '../../_lib/response.js';
import {
  assertD1Binding,
  getAlbumForCapabilityCheck,
  listAlbumImages,
  deleteAlbumRecordAsAdmin
} from '../../_lib/database.js';
import { assertR2Binding, deleteObject } from '../../_lib/storage.js';
import { removeUsageForAlbum } from '../../_lib/usage.js';
import { requireAdminSession } from '../../_lib/admin-auth.js';
import { assertAllowedMethods, validateQueryParams } from '../../_lib/validation.js';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export async function onRequest(context) {
  const { request, env, params, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['DELETE']);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);
  assertR2Binding(env);

  await requireAdminSession(context);

  const albumId = typeof params?.albumId === 'string' ? params.albumId : '';
  if (!ID_PATTERN.test(albumId)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid album identifier.');
  }

  const album = await getAlbumForCapabilityCheck(env, albumId);
  if (!album) {
    throw new ApiError(404, 'ALBUM_NOT_FOUND', 'Album not found.');
  }

  const images = await listAlbumImages(env, albumId);
  for (const img of images) {
    await deleteObject(env, img.r2Key);
  }

  const result = await deleteAlbumRecordAsAdmin(env, albumId);
  await removeUsageForAlbum(env, albumId);

  return createSuccessResponse(
    {
      deleted: result.deleted,
      albumId,
      deletedObjects: images.length
    },
    {
      status: 200,
      requestId
    }
  );
}
