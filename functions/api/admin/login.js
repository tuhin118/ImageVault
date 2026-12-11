import { ApiError } from '../_lib/errors.js';
import { createSuccessResponse } from '../_lib/response.js';
import { assertD1Binding } from '../_lib/database.js';
import { enforceRateLimit } from '../_lib/rate-limit.js';
import {
  assertAllowedMethods,
  validateQueryParams,
  readValidatedJsonBody
} from '../_lib/validation.js';
import {
  verifyAdminAccessCode,
  createAdminSession,
  buildAdminSessionCookie
} from '../_lib/admin-auth.js';

export async function onRequest(context) {
  const { request, env, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['POST']);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);

  // Enforce login rate limit BEFORE running PBKDF2 to protect Workers CPU & stop brute-force
  await enforceRateLimit(env, request, {
    scope: 'admin_login',
    maxRequests: 8,
    windowMs: 900_000 // 8 attempts per 15 minutes
  });

  const body = await readValidatedJsonBody(request, 2048);
  const candidateCode = typeof body.code === 'string' ? body.code : '';

  const isValid = await verifyAdminAccessCode(env, candidateCode);
  if (!isValid) {
    // Generic message; never reveal whether any code exists or how many codes are configured
    throw new ApiError(401, 'INVALID_ADMIN_CODE', 'Invalid access code.');
  }

  const session = await createAdminSession(env);

  return createSuccessResponse(
    {
      authenticated: true,
      expiresAt: session.expiresAt
    },
    {
      status: 200,
      requestId,
      headers: {
        'Set-Cookie': buildAdminSessionCookie(session.rawToken)
      }
    }
  );
}
