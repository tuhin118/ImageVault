import { ApiError } from './_lib/errors.js';

export function onRequest() {
  throw new ApiError(404, 'ROUTE_NOT_FOUND', 'The requested API endpoint does not exist.');
}
