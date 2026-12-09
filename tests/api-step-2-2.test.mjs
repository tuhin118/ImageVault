import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequest as apiMiddleware } from '../functions/api/_middleware.js';
import { onRequest as healthHandler } from '../functions/api/health.js';
import { onRequest as catchAllHandler } from '../functions/api/[[path]].js';
import {
  readValidatedJsonBody,
  validateNoBodyOnSafeMethod
} from '../functions/api/_lib/validation.js';
import { ApiError } from '../functions/api/_lib/errors.js';

function createTestContext(request, env = {}, routeHandler = healthHandler) {
  const context = {
    request,
    env,
    params: {},
    data: {},
    next: () => routeHandler(context)
  };
  return apiMiddleware(context);
}

test('GET /api/health returns consistent success JSON and security headers', async () => {
  const req = new Request('https://imagevault.pages.dev/api/health', { method: 'GET' });
  assert.equal(req.body, null);

  const res = await createTestContext(req, {
    APP_ENV: 'production',
    ALLOWED_ORIGIN: 'https://imagevault.pages.dev'
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(res.headers.get('Cache-Control'), 'no-store, no-cache, must-revalidate');
  assert.ok(res.headers.get('X-Request-Id'));

  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.error, null);
  assert.equal(body.data.status, 'ok');
  assert.equal(body.data.service, 'imagevault-api');
  assert.equal(body.data.environment, 'production');
  assert.equal(body.data.configuration.allowedOriginConfigured, true);
  assert.equal(body.meta.step, '2.2');
});

test('GET /api/health accepts explicit Content-Length: 0 without body', async () => {
  const req = new Request('https://imagevault.pages.dev/api/health', {
    method: 'GET',
    headers: { 'Content-Length': '0' }
  });
  const res = await createTestContext(req);
  assert.equal(res.status, 200);
});

test('POST /api/health is rejected with 405 Method Not Allowed', async () => {
  const req = new Request('https://imagevault.pages.dev/api/health', { method: 'POST' });
  const res = await createTestContext(req);

  assert.equal(res.status, 405);
  assert.equal(res.headers.get('Allow'), 'GET, OPTIONS');

  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.data, null);
  assert.equal(body.error.code, 'METHOD_NOT_ALLOWED');
});

test('GET /api/health rejects body-indicating headers with 400 INVALID_REQUEST', async () => {
  const getWithLengthReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'GET',
    headers: { 'Content-Length': '12' }
  });
  const getWithLengthRes = await createTestContext(getWithLengthReq);
  assert.equal(getWithLengthRes.status, 400);
  const lengthBody = await getWithLengthRes.json();
  assert.equal(lengthBody.error.code, 'INVALID_REQUEST');

  const invalidLengthReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'GET',
    headers: { 'Content-Length': 'abc' }
  });
  const invalidLengthRes = await createTestContext(invalidLengthReq);
  assert.equal(invalidLengthRes.status, 400);
  const invalidLengthBody = await invalidLengthRes.json();
  assert.equal(invalidLengthBody.error.code, 'INVALID_REQUEST');

  const transferEncodingReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'GET',
    headers: { 'Transfer-Encoding': 'chunked' }
  });
  const transferEncodingRes = await createTestContext(transferEncodingReq);
  assert.equal(transferEncodingRes.status, 400);
  const teBody = await transferEncodingRes.json();
  assert.equal(teBody.error.code, 'INVALID_REQUEST');
});

test('validateNoBodyOnSafeMethod rejects a real Web Request carrying a body stream without consuming it', () => {
  // Standard WHATWG Fetch forbids constructing `new Request(url, { method: 'GET', body })`,
  // so we verify the `request.body !== null` stream guard directly using a genuine Web Request body stream.
  const reqWithStream = new Request('https://imagevault.pages.dev/api/health', {
    method: 'POST',
    body: 'unexpected-payload'
  });

  assert.notEqual(reqWithStream.body, null);
  assert.throws(
    () => validateNoBodyOnSafeMethod(reqWithStream),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_REQUEST'
  );
  assert.equal(reqWithStream.bodyUsed, false);
});

test('Invalid query and JSON payload requests are rejected safely with 400 / 413 / 415', async () => {
  const badQueryReq = new Request('https://imagevault.pages.dev/api/health?debug=true', { method: 'GET' });
  const badQueryRes = await createTestContext(badQueryReq);
  assert.equal(badQueryRes.status, 400);
  const badQueryBody = await badQueryRes.json();
  assert.equal(badQueryBody.error.code, 'INVALID_QUERY');

  const badCtReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{}'
  });
  await assert.rejects(
    () => readValidatedJsonBody(badCtReq),
    (err) => err instanceof ApiError && err.status === 415 && err.code === 'UNSUPPORTED_MEDIA_TYPE'
  );

  const bigReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: 'a'.repeat(200) })
  });
  await assert.rejects(
    () => readValidatedJsonBody(bigReq, 64),
    (err) => err instanceof ApiError && err.status === 413 && err.code === 'PAYLOAD_TOO_LARGE'
  );

  const malformedReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad-json'
  });
  await assert.rejects(
    () => readValidatedJsonBody(malformedReq),
    (err) => err instanceof ApiError && err.status === 400 && err.code === 'INVALID_JSON'
  );
});

test('CORS allows configured origin and supports OPTIONS preflight without wildcard', async () => {
  const env = { ALLOWED_ORIGIN: 'https://app.imagevault.test' };

  const preflightReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.imagevault.test' }
  });
  const preflightRes = await createTestContext(preflightReq, env);
  assert.equal(preflightRes.status, 204);
  assert.equal(preflightRes.headers.get('Access-Control-Allow-Origin'), 'https://app.imagevault.test');
  assert.equal(preflightRes.headers.get('Vary'), 'Origin');

  const getReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'GET',
    headers: { Origin: 'https://app.imagevault.test' }
  });
  const getRes = await createTestContext(getReq, env);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('Access-Control-Allow-Origin'), 'https://app.imagevault.test');
});

test('CORS rejects disallowed or null origins with 403 and no ACAO header', async () => {
  const env = { ALLOWED_ORIGIN: 'https://app.imagevault.test' };

  const evilReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'GET',
    headers: { Origin: 'https://evil.example' }
  });
  const evilRes = await createTestContext(evilReq, env);
  assert.equal(evilRes.status, 403);
  assert.equal(evilRes.headers.get('Access-Control-Allow-Origin'), null);

  const nullOriginReq = new Request('https://imagevault.pages.dev/api/health', {
    method: 'OPTIONS',
    headers: { Origin: 'null' }
  });
  const nullRes = await createTestContext(nullOriginReq, env);
  assert.equal(nullRes.status, 403);
  assert.equal(nullRes.headers.get('Access-Control-Allow-Origin'), null);
});

test('Unexpected internal errors never expose exception details', async () => {
  const req = new Request('https://imagevault.pages.dev/api/health', { method: 'GET' });
  const failingRoute = () => {
    throw new Error('SECRET_INTERNAL_STACK_DETAIL_DO_NOT_EXPOSE');
  };

  const res = await createTestContext(req, {}, failingRoute);
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'INTERNAL_ERROR');
  assert.equal(body.error.message, 'An unexpected internal error occurred.');
  assert.equal(JSON.stringify(body).includes('SECRET_INTERNAL_STACK_DETAIL'), false);
});

test('Missing optional bindings return safe false availability without secrets', async () => {
  const req = new Request('https://imagevault.pages.dev/api/health', { method: 'GET' });
  const res = await createTestContext(req, {
    SECRET_API_KEY: 'must-never-appear-in-response'
  });

  assert.equal(res.status, 200);
  const rawText = await res.text();
  assert.equal(rawText.includes('must-never-appear-in-response'), false);
  assert.equal(rawText.includes('SECRET_API_KEY'), false);

  const body = JSON.parse(rawText);
  assert.equal(body.data.environment, 'unspecified');
  assert.equal(body.data.configuration.allowedOriginConfigured, false);
  assert.equal(body.data.bindings.r2Bucket, false);
  assert.equal(body.data.bindings.d1Database, false);
});

test('Unknown API route returns standardized 404 JSON error', async () => {
  const req = new Request('https://imagevault.pages.dev/api/unknown', { method: 'GET' });
  const res = await createTestContext(req, {}, catchAllHandler);

  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'ROUTE_NOT_FOUND');
});
