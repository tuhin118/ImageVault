const API_VERSION = 'v1';
const ARCHITECTURE_STEP = '2.2';

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Resource-Policy': 'same-site',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Pragma': 'no-cache'
};

export function generateRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function buildMeta(requestId) {
  return {
    apiVersion: API_VERSION,
    step: ARCHITECTURE_STEP,
    requestId,
    timestamp: new Date().toISOString()
  };
}

export function applyApiHeaders(headers, requestId, extraHeaders = {}) {
  for (const [key, value] of Object.entries(BASE_SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  if (requestId) {
    headers.set('X-Request-Id', requestId);
  }
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (value !== undefined && value !== null) {
      headers.set(key, String(value));
    }
  }
  return headers;
}

export function createSuccessResponse(data, { status = 200, requestId, headers = {} } = {}) {
  const payload = {
    ok: true,
    data,
    error: null,
    meta: buildMeta(requestId)
  };

  const responseHeaders = new Headers({
    'Content-Type': 'application/json; charset=utf-8'
  });
  applyApiHeaders(responseHeaders, requestId, headers);

  return new Response(JSON.stringify(payload), {
    status,
    headers: responseHeaders
  });
}

export function createErrorResponse({
  status = 500,
  code = 'INTERNAL_ERROR',
  message = 'Request failed.',
  requestId,
  headers = {}
} = {}) {
  const payload = {
    ok: false,
    data: null,
    error: {
      code,
      message
    },
    meta: buildMeta(requestId)
  };

  const responseHeaders = new Headers({
    'Content-Type': 'application/json; charset=utf-8'
  });
  applyApiHeaders(responseHeaders, requestId, headers);

  return new Response(JSON.stringify(payload), {
    status,
    headers: responseHeaders
  });
}

export function createPreflightResponse(requestId, extraHeaders = {}) {
  const responseHeaders = new Headers();
  applyApiHeaders(responseHeaders, requestId, extraHeaders);
  return new Response(null, {
    status: 204,
    headers: responseHeaders
  });
}

export function withApiSecurityHeaders(response, requestId, extraHeaders = {}) {
  const headers = new Headers(response.headers);
  applyApiHeaders(headers, requestId, extraHeaders);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
