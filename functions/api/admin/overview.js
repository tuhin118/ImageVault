import { createSuccessResponse } from '../_lib/response.js';
import {
  assertD1Binding,
  getAdminOverviewStats,
  PUBLISH_EXPIRATION_SECONDS
} from '../_lib/database.js';
import { inspectEnvironment } from '../_lib/env.js';
import { HOURLY_UPLOAD_LIMIT_BYTES } from '../_lib/usage.js';
import { requireAdminSession } from '../_lib/admin-auth.js';
import {
  assertAllowedMethods,
  validateNoBodyOnSafeMethod,
  validateQueryParams
} from '../_lib/validation.js';

export async function onRequest(context) {
  const { request, env, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['GET']);
  validateNoBodyOnSafeMethod(request);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);

  await requireAdminSession(context);

  const overview = await getAdminOverviewStats(env);
  const envInfo = inspectEnvironment(env);

  return createSuccessResponse(
    {
      overview,
      system: {
        environment: envInfo.environment,
        bindings: envInfo.bindings,
        hourlyLimitPerUserBytes: HOURLY_UPLOAD_LIMIT_BYTES,
        expirationSeconds: PUBLISH_EXPIRATION_SECONDS
      }
    },
    {
      status: 200,
      requestId
    }
  );
}
