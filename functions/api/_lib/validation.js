import { ApiError } from './errors.js';

const DEFAULT_MAX_QUERY_LENGTH = 512;
const DEFAULT_MAX_JSON_BYTES = 16 * 1024; // 16 KB

export function assertAllowedMethods(request, allowedMethods) {
  const method = (request.method || '').toUpperCase();
  const normalized = allowedMethods.map((m) => m.toUpperCase());
  const allowHeader = Array.from(new Set([...normalized, 'OPTIONS'])).join(', ');

  if (!normalized.includes(method)) {
    throw new ApiError(
      405,
      'METHOD_NOT_ALLOWED',
      `HTTP method ${method || 'UNKNOWN'} is not allowed on this endpoint.`,
      { Allow: allowHeader }
    );
  }
}

export function validateNoBodyOnSafeMethod(request) {
  // Reject any attached body stream without reading or consuming it
  if (request.body !== null && request.body !== undefined) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Request body is not allowed for this HTTP method.');
  }

  const contentLengthRaw = request.headers.get('Content-Length');
  if (contentLengthRaw !== null) {
    const trimmed = contentLengthRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ApiError(400, 'INVALID_REQUEST', 'Invalid Content-Length header.');
    }
    if (Number(trimmed) > 0) {
      throw new ApiError(400, 'INVALID_REQUEST', 'Request body is not allowed for this HTTP method.');
    }
  }

  if (request.headers.get('Transfer-Encoding') !== null) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Encoded request body is not allowed for this HTTP method.');
  }
}

export function validateQueryParams(url, allowedKeys = [], maxLength = DEFAULT_MAX_QUERY_LENGTH) {
  if (url.search.length > maxLength) {
    throw new ApiError(400, 'INVALID_QUERY', 'Query string exceeds maximum allowed length.');
  }

  const allowedSet = new Set(allowedKeys);
  for (const key of url.searchParams.keys()) {
    if (!allowedSet.has(key)) {
      throw new ApiError(400, 'INVALID_QUERY', 'Unsupported query parameter provided.');
    }
  }
}

export function validateJsonContentType(request) {
  const contentType = request.headers.get('Content-Type') || '';
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (mime !== 'application/json') {
    throw new ApiError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Content-Type must be application/json.'
    );
  }
}

export async function readValidatedJsonBody(request, maxBytes = DEFAULT_MAX_JSON_BYTES) {
  validateJsonContentType(request);

  const contentLengthRaw = request.headers.get('Content-Length');
  if (contentLengthRaw !== null) {
    const trimmed = contentLengthRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ApiError(400, 'INVALID_REQUEST', 'Invalid Content-Length header.');
    }
    if (Number(trimmed) > maxBytes) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `Request payload exceeds ${maxBytes} bytes limit.`);
    }
  }

  if (!request.body) {
    throw new ApiError(400, 'INVALID_JSON', 'Request body must contain valid JSON.');
  }

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `Request payload exceeds ${maxBytes} bytes limit.`);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(400, 'INVALID_REQUEST', 'Unable to read request body.');
  }

  if (totalBytes === 0) {
    throw new ApiError(400, 'INVALID_JSON', 'Request body must not be empty.');
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let parsed;
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(merged);
    parsed = JSON.parse(decoded);
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Malformed JSON request payload.');
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'INVALID_JSON', 'JSON payload must be a plain object.');
  }

  return parsed;
}
