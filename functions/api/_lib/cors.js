function normalizeOrigin(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null') {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseConfiguredOrigins(env = {}) {
  const raw = typeof env.ALLOWED_ORIGIN === 'string' ? env.ALLOWED_ORIGIN : '';
  const hasExplicitConfig = raw.trim().length > 0;
  const allowedOrigins = new Set();

  if (hasExplicitConfig) {
    for (const part of raw.split(',')) {
      const normalized = normalizeOrigin(part);
      if (normalized) {
        allowedOrigins.add(normalized);
      }
    }
  }

  return { hasExplicitConfig, allowedOrigins };
}

export function evaluateCors(request, env = {}) {
  const requestOriginHeader = request.headers.get('Origin');
  const baseHeaders = { Vary: 'Origin' };

  // Non-browser / direct same-host requests without an Origin header
  if (requestOriginHeader === null) {
    return {
      allowed: true,
      origin: null,
      headers: baseHeaders
    };
  }

  const normalizedRequestOrigin = normalizeOrigin(requestOriginHeader);
  if (!normalizedRequestOrigin) {
    return {
      allowed: false,
      origin: null,
      headers: baseHeaders
    };
  }

  const { hasExplicitConfig, allowedOrigins } = parseConfiguredOrigins(env);
  let isAllowed = false;

  if (hasExplicitConfig) {
    // Strictly allow only server-configured ImageVault origins
    isAllowed = allowedOrigins.has(normalizedRequestOrigin);
  } else {
    // Fallback when ALLOWED_ORIGIN is unset: allow only exact same-origin from canonical request.url
    try {
      const requestUrlOrigin = new URL(request.url).origin;
      isAllowed = normalizedRequestOrigin === requestUrlOrigin;
    } catch {
      isAllowed = false;
    }
  }

  if (!isAllowed) {
    return {
      allowed: false,
      origin: normalizedRequestOrigin,
      headers: baseHeaders
    };
  }

  return {
    allowed: true,
    origin: normalizedRequestOrigin,
    headers: {
      ...baseHeaders,
      'Access-Control-Allow-Origin': normalizedRequestOrigin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600'
    }
  };
}
