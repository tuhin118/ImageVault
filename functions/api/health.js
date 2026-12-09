import { createSuccessResponse } from './_lib/response.js';
import { inspectEnvironment } from './_lib/env.js';
import {
  assertAllowedMethods,
  validateNoBodyOnSafeMethod,
  validateQueryParams
} from './_lib/validation.js';

export async function onRequest(context) {
  const { request, env, data } = context;

  assertAllowedMethods(request, ['GET']);
  validateNoBodyOnSafeMethod(request);

  const url = new URL(request.url);
  validateQueryParams(url, []);

  const envStatus = inspectEnvironment(env);

  return createSuccessResponse(
    {
      status: 'ok',
      service: 'imagevault-api',
      ...envStatus
    },
    {
      status: 200,
      requestId: data?.requestId
    }
  );
}
