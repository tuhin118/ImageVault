import { createSuccessResponse } from '../_lib/response.js';
import { assertD1Binding } from '../_lib/database.js';
import { assertAllowedMethods, validateQueryParams } from '../_lib/validation.js';
import {
  revokeAdminSession,
  buildClearAdminSessionCookie
} from '../_lib/admin-auth.js';

export async function onRequest(context) {
  const { request, env, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['POST']);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);

  await revokeAdminSession(env, request);

  return createSuccessResponse(
    {
      authenticated: false
    },
    {
      status: 200,
      requestId,
      headers: {
        'Set-Cookie': buildClearAdminSessionCookie()
      }
    }
  );
}
