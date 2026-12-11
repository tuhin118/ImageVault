import { createSuccessResponse } from '../_lib/response.js';
import { assertD1Binding } from '../_lib/database.js';
import {
  assertAllowedMethods,
  validateNoBodyOnSafeMethod,
  validateQueryParams
} from '../_lib/validation.js';
import { getActiveAdminSession } from '../_lib/admin-auth.js';

export async function onRequest(context) {
  const { request, env, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['GET']);
  validateNoBodyOnSafeMethod(request);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);

  const session = await getActiveAdminSession(env, request);

  return createSuccessResponse(
    session
      ? { authenticated: true, expiresAt: session.expiresAt }
      : { authenticated: false, expiresAt: null },
    {
      status: 200,
      requestId
    }
  );
}
