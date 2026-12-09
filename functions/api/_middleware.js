import { evaluateCors } from './_lib/cors.js';
import { handleApiError } from './_lib/errors.js';
import {
  generateRequestId,
  createErrorResponse,
  createPreflightResponse,
  withApiSecurityHeaders
} from './_lib/response.js';

export async function onRequest(context) {
  const { request, env, next } = context;
  const requestId = generateRequestId();
  context.data = context.data || {};
  context.data.requestId = requestId;

  const cors = evaluateCors(request, env);

  if (request.method === 'OPTIONS') {
    if (!cors.allowed) {
      return createErrorResponse({
        status: 403,
        code: 'CORS_ORIGIN_DENIED',
        message: 'Cross-origin request is not permitted.',
        requestId,
        headers: cors.headers
      });
    }
    return createPreflightResponse(requestId, cors.headers);
  }

  if (!cors.allowed) {
    return createErrorResponse({
      status: 403,
      code: 'CORS_ORIGIN_DENIED',
      message: 'Cross-origin request is not permitted.',
      requestId,
      headers: cors.headers
    });
  }

  try {
    const response = await next();
    return withApiSecurityHeaders(response, requestId, cors.headers);
  } catch (err) {
    return handleApiError(err, requestId, cors.headers);
  }
}
