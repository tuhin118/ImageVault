import { ApiError } from './errors.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateCapabilityToken() {
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new ApiError(500, 'INTERNAL_ERROR', 'Cryptographic random generator is unavailable.');
  }
  const bytes = new Uint8Array(32); // 256-bit high-entropy token
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function hashTokenSha256(token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid capability token format.');
  }
  const encoded = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

export function extractBearerToken(request) {
  const header = request.headers.get('Authorization');
  if (typeof header !== 'string') {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Bearer upload token is required.');
  }
  const match = header.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/i);
  if (!match) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid Authorization header.');
  }
  return match[1];
}

export function isValidTokenSyntax(token) {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}
