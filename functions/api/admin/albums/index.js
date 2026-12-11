import { ApiError } from '../../_lib/errors.js';
import { createSuccessResponse } from '../../_lib/response.js';
import {
  assertD1Binding,
  listAllAlbumsForAdmin
} from '../../_lib/database.js';
import { requireAdminSession } from '../../_lib/admin-auth.js';
import {
  assertAllowedMethods,
  validateNoBodyOnSafeMethod,
  validateQueryParams
} from '../../_lib/validation.js';

function parseOptionalInt(raw, fallback) {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new ApiError(400, 'INVALID_QUERY', 'Pagination parameters must be non-negative integers.');
  }
  return Number(raw.trim());
}

export async function onRequest(context) {
  const { request, env, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['GET']);
  validateNoBodyOnSafeMethod(request);

  const url = new URL(request.url);
  validateQueryParams(url, ['limit', 'offset', 'status']);
  assertD1Binding(env);

  await requireAdminSession(context);

  const limit = parseOptionalInt(url.searchParams.get('limit'), 50);
  const offset = parseOptionalInt(url.searchParams.get('offset'), 0);
  const statusParam = url.searchParams.get('status');
  const status = statusParam !== null && statusParam.trim() !== '' ? statusParam.trim() : null;

  const albums = await listAllAlbumsForAdmin(env, { limit, offset, status });

  return createSuccessResponse(
    { albums },
    {
      status: 200,
      requestId
    }
  );
}
