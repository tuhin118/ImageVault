import { ApiError } from './errors.js';
import {
  generateCapabilityToken,
  hashTokenSha256,
  constantTimeEqual,
  isValidTokenSyntax
} from './auth.js';
import { assertD1Binding } from './database.js';

export const ADMIN_COOKIE_NAME = 'iv_admin';
export const ADMIN_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const MAX_PBKDF2_ITERATIONS = 100_000; // Cloudflare Workers runtime limit
const MIN_PBKDF2_ITERATIONS = 1_000;
const MAX_ACCESS_CODE_LENGTH = 128;

function fromBase64Url(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function getConfiguredAdminCodeHashes(env = {}) {
  const hashes = [];
  const slotKeys = [
    'ADMIN_CODE_HASH_1',
    'ADMIN_CODE_HASH_2',
    'ADMIN_CODE_HASH_3',
    'ADMIN_CODE_HASH_4'
  ];

  for (const key of slotKeys) {
    if (typeof env[key] === 'string' && env[key].trim().length > 0) {
      hashes.push(env[key].trim());
    }
  }

  if (typeof env.ADMIN_CODE_HASHES === 'string' && env.ADMIN_CODE_HASHES.trim().length > 0) {
    for (const part of env.ADMIN_CODE_HASHES.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        hashes.push(trimmed);
      }
    }
  }

  return hashes;
}

export async function verifySingleAdminCodeHash(candidateCode, storedHash) {
  if (typeof candidateCode !== 'string' || typeof storedHash !== 'string') {
    return false;
  }

  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') {
    return false;
  }

  const iterations = Number(parts[1]);
  if (
    !Number.isSafeInteger(iterations)
    || iterations < MIN_PBKDF2_ITERATIONS
    || iterations > MAX_PBKDF2_ITERATIONS
  ) {
    return false;
  }

  let salt;
  let expectedB64;
  try {
    salt = fromBase64Url(parts[2]);
    expectedB64 = parts[3];
    if (salt.byteLength < 8 || expectedB64.length < 16) {
      return false;
    }
  } catch {
    return false;
  }

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(candidateCode),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );

  const actualB64 = toBase64Url(new Uint8Array(derivedBits));
  return constantTimeEqual(actualB64, expectedB64);
}

export async function verifyAdminAccessCode(env, rawCode) {
  const configuredHashes = getConfiguredAdminCodeHashes(env);
  if (configuredHashes.length === 0) {
    throw new ApiError(503, 'ADMIN_AUTH_UNAVAILABLE', 'Administrator access is not configured.');
  }

  if (typeof rawCode !== 'string' || rawCode.length === 0 || rawCode.length > MAX_ACCESS_CODE_LENGTH) {
    return false;
  }

  // Evaluate all configured hashes without short-circuiting so timing reveals nothing
  let matchedAny = false;
  for (const storedHash of configuredHashes) {
    const matched = await verifySingleAdminCodeHash(rawCode, storedHash);
    if (matched) {
      matchedAny = true;
    }
  }

  return matchedAny;
}

export function extractAdminSessionCookie(request) {
  const cookieHeader = request.headers.get('Cookie');
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return null;
  }

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const name = pair.slice(0, idx).trim();
    if (name !== ADMIN_COOKIE_NAME) continue;
    const value = pair.slice(idx + 1).trim();
    if (isValidTokenSyntax(value)) {
      return value;
    }
    return null;
  }
  return null;
}

export function buildAdminSessionCookie(token, maxAgeSeconds = ADMIN_SESSION_TTL_SECONDS) {
  return `${ADMIN_COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

export function buildClearAdminSessionCookie() {
  return `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export async function createAdminSession(env, nowMs = Date.now()) {
  const db = assertD1Binding(env);
  const rawToken = generateCapabilityToken();
  const tokenHash = await hashTokenSha256(rawToken);
  const sessionId = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : generateCapabilityToken();

  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ADMIN_SESSION_TTL_SECONDS * 1000).toISOString();

  await db
    .prepare(`
      INSERT INTO admin_sessions (id, session_token_hash, created_at, expires_at, revoked_at)
      VALUES (?, ?, ?, ?, NULL)
    `)
    .bind(sessionId, tokenHash, createdAt, expiresAt)
    .run();

  return {
    rawToken,
    expiresAt
  };
}

export async function getActiveAdminSession(env, request, nowMs = Date.now()) {
  const rawToken = extractAdminSessionCookie(request);
  if (!rawToken) return null;

  const db = assertD1Binding(env);
  const tokenHash = await hashTokenSha256(rawToken);
  const nowIso = new Date(nowMs).toISOString();

  const row = await db
    .prepare(`
      SELECT id, created_at, expires_at, revoked_at
      FROM admin_sessions
      WHERE session_token_hash = ?
        AND revoked_at IS NULL
        AND expires_at > ?
      LIMIT 1
    `)
    .bind(tokenHash, nowIso)
    .first();

  if (!row) return null;

  return {
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at
  };
}

export async function requireAdminSession(context, nowMs = Date.now()) {
  const session = await getActiveAdminSession(context.env, context.request, nowMs);
  if (!session) {
    throw new ApiError(401, 'ADMIN_UNAUTHORIZED', 'Administrator authentication is required.');
  }
  return session;
}

export async function revokeAdminSession(env, request, nowMs = Date.now()) {
  const rawToken = extractAdminSessionCookie(request);
  if (!rawToken) return;

  const db = assertD1Binding(env);
  const tokenHash = await hashTokenSha256(rawToken);
  const nowIso = new Date(nowMs).toISOString();

  await db
    .prepare(`
      UPDATE admin_sessions
      SET revoked_at = ?
      WHERE session_token_hash = ? AND revoked_at IS NULL
    `)
    .bind(nowIso, tokenHash)
    .run();
}
