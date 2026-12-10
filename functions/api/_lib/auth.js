import { ApiError } from './errors.js';

const OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function requireAuthenticatedOwner(context) {
  const auth = context && typeof context === 'object' ? context.data?.auth : null;
  if (!auth || typeof auth !== 'object' || typeof auth.ownerId !== 'string') {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  }

  const ownerId = auth.ownerId;
  if (!OWNER_ID_PATTERN.test(ownerId)) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication context is invalid.');
  }

  return { ownerId };
}
