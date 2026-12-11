import { ApiError } from '../../_lib/errors.js';
import { createSuccessResponse } from '../../_lib/response.js';
import {
  assertD1Binding,
  getImageByIdForAdmin,
  deleteImageRecordAsAdmin
} from '../../_lib/database.js';
import {
  assertR2Binding,
  getObject,
  headObject,
  deleteObject
} from '../../_lib/storage.js';
import { removeUsageForImage } from '../../_lib/usage.js';
import { requireAdminSession } from '../../_lib/admin-auth.js';
import { assertAllowedMethods, validateQueryParams } from '../../_lib/validation.js';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export async function onRequest(context) {
  const { request, env, params, data } = context;
  const requestId = data?.requestId;
  const method = (request.method || '').toUpperCase();

  assertAllowedMethods(request, ['GET', 'HEAD', 'DELETE']);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);
  assertR2Binding(env);

  await requireAdminSession(context);

  const imageId = typeof params?.imageId === 'string' ? params.imageId : '';
  if (!ID_PATTERN.test(imageId)) {
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid image identifier.');
  }

  const image = await getImageByIdForAdmin(env, imageId);
  if (!image) {
    throw new ApiError(404, 'IMAGE_NOT_FOUND', 'Image not found.');
  }

  if (method === 'DELETE') {
    await deleteObject(env, image.r2Key);
    const result = await deleteImageRecordAsAdmin(env, imageId);
    await removeUsageForImage(env, imageId);

    return createSuccessResponse(
      {
        deleted: result.deleted,
        imageId
      },
      {
        status: 200,
        requestId
      }
    );
  }

  if (method === 'HEAD') {
    const head = await headObject(env, image.r2Key);
    if (!head) {
      throw new ApiError(404, 'IMAGE_NOT_FOUND', 'Image object missing from storage.');
    }
    const headers = new Headers({
      'Content-Type': head.httpMetadata?.contentType || image.contentType
    });
    if (typeof head.size === 'number') {
      headers.set('Content-Length', String(head.size));
    }
    return new Response(null, { status: 200, headers });
  }

  const obj = await getObject(env, image.r2Key);
  if (!obj || obj.body === null) {
    throw new ApiError(404, 'IMAGE_NOT_FOUND', 'Image object missing from storage.');
  }

  const headers = new Headers({
    'Content-Type': obj.httpMetadata?.contentType || image.contentType
  });
  if (typeof obj.size === 'number') {
    headers.set('Content-Length', String(obj.size));
  }
  return new Response(obj.body, { status: 200, headers });
}
