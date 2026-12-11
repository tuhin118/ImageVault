import { createSuccessResponse } from './_lib/response.js';
import { assertD1Binding } from './_lib/database.js';
import { getHourlyUsage } from './_lib/usage.js';
import {
  assertAllowedMethods,
  validateNoBodyOnSafeMethod,
  validateQueryParams
} from './_lib/validation.js';

export async function onRequest(context) {
  const { request, env, data } = context;
  const requestId = data?.requestId;

  assertAllowedMethods(request, ['GET']);
  validateNoBodyOnSafeMethod(request);
  validateQueryParams(new URL(request.url), []);
  assertD1Binding(env);

  const usage = await getHourlyUsage(env, request);

  return createSuccessResponse(
    { usage },
    {
      status: 200,
      requestId
    }
  );
}
