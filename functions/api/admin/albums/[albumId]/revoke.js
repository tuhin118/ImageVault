import { ApiError } from '../../../_lib/errors.js';
import { createSuccessResponse } from '../../../_lib/response.js';
import {
  assertD1Binding,
  revokeAlbumAsAdmin
} from '../../../_lib/database.js';
import { requireAdminSession } from '../../../_lib/admin-auth.js';
import { assertAllowedMethods, validateQueryParams } from '../../../_lib/validation.js';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export async function onRequest(context) {
  const { request, env, params, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['POST']);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);

  await requireAdminSession(context);

  const albumId = typeof params?.albumId === 'string' ? params.albumId : '';
  if (!ID_PATTERN.test(albumId)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid album identifier.');
  }

  const updated = await revokeAlbumAsAdmin(env, albumId);
  if (!updated) {
    throw new ApiError(404, 'ALBUM_NOT_FOUND', 'Album not found.');
  }

  return createSuccessResponse(
    {
      album: {
        id: updated.id,
        status: updated.status,
        revokedAt: updated.revokedAt
      }
    },
    {
      status: 200,
      requestId
    }
  );
}
