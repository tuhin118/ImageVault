import { createErrorResponse } from './response.js';

export class ApiError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function handleApiError(err, requestId, corsHeaders = {}) {
  if (err instanceof ApiError) {
    return createErrorResponse({
      status: err.status,
      code: err.code,
      message: err.message,
      requestId,
      headers: {
        ...corsHeaders,
        ...err.headers
      }
    });
  }

  // Log minimal safe metadata only; never log secrets, headers, or request bodies
  console.error('Unhandled API error', {
    requestId,
    errorType: err && typeof err.name === 'string' ? err.name : 'Error'
  });

  return createErrorResponse({
    status: 500,
    code: 'INTERNAL_ERROR',
    message: 'An unexpected internal error occurred.',
    requestId,
    headers: corsHeaders
  });
}
