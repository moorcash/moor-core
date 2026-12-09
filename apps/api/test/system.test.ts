import { MockNotAllowedError } from '@moor/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp, createInMemoryRepositories, loadConfig } from '../src/index';
import { PRODUCTION_WEB, buildTestApp } from './helpers';
import type { ErrorJson } from './helpers';

describe('system routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('reports liveness and flags the mock build', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', mock: true });
  });

  it('reports readiness of the in-memory store', async () => {
    const response = await app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready', checks: { storage: true } });
  });

  it('serves placeholder metrics in Prometheus text format', async () => {
    await app.inject({ method: 'GET', url: '/health' });
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/plain/);
    expect(response.body).toContain('# TYPE moor_api_requests_total counter');
    expect(response.body).toMatch(/moor_api_requests_total\{status_class="2xx"\} \d+/);
  });

  it('returns a structured 404 that does not echo the path', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/nope<script>',
      headers: { 'x-request-id': 'test-req-1' },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'There is no route at this path.',
        requestId: 'test-req-1',
      },
    });
  });

  it('echoes a plain request id and replaces an unsafe one', async () => {
    const kept = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'abc-123' },
    });
    expect(kept.headers['x-request-id']).toBe('abc-123');

    const replaced = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'bad id\nwith newline' },
    });
    expect(replaced.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('sets no-store and the security headers on every response', async () => {
    for (const url of ['/health', '/v1/assets', '/no-such-route']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.headers).toMatchObject({
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
      });
      expect(response.headers['permissions-policy']).toContain('camera=()');
      // HSTS only in production, where the config insists on https; a preview runs on plain-http localhost.
      expect(response.headers).not.toHaveProperty('strict-transport-security');
    }
  });

  it('answers CORS preflight for the configured web origin only', async () => {
    const allowed = await app.inject({
      method: 'OPTIONS',
      url: '/v1/assets',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET' },
    });
    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');

    const denied = await app.inject({
      method: 'OPTIONS',
      url: '/v1/assets',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('maps malformed JSON to a stable error code', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/quotes/send',
      headers: { 'content-type': 'application/json' },
      payload: '{"chainId":',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<ErrorJson>().error.code).toBe('BAD_REQUEST');
  });

  it('rejects bodies over the configured limit', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/quotes/send',
      payload: { padding: 'x'.repeat(70_000) },
    });
    expect(response.statusCode).toBe(413);
    expect(response.json<ErrorJson>().error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('serves an OpenAPI document listing every v1 route', async () => {
    const response = await app.inject({ method: 'GET', url: '/openapi.json' });
    const doc = response.json<{ openapi: string; paths: Record<string, unknown> }>();
    expect(doc.openapi).toMatch(/^3\./);
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        '/health',
        '/ready',
        '/v1/chains',
        '/v1/assets',
        '/v1/quotes/send',
        '/v1/quotes/swap',
        '/v1/transactions',
        '/v1/transactions/{id}',
        '/v1/transactions/{id}/transitions',
        '/v1/relayers',
        '/v1/activity',
      ]),
    );
  });
});

describe('readiness when storage is down', () => {
  it.each([
    ['reports false', () => Promise.resolve(false)],
    ['throws', () => Promise.reject(new Error('connection refused'))],
  ])('returns 503 when the store %s', async (_label, ping) => {
    const repositories = { ...createInMemoryRepositories({ target: 'preview' }), ping };
    const app = await buildTestApp({ repositories });
    const response = await app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'not_ready', checks: { storage: false } });
    await app.close();
  });
});

describe('unexpected errors', () => {
  it('hides internals behind a generic 500', async () => {
    const repositories = createInMemoryRepositories({ target: 'preview' });
    repositories.assets.list = () => Promise.reject(new Error('db password is hunter2'));
    const app = await buildTestApp({ repositories });
    const response = await app.inject({ method: 'GET', url: '/v1/assets' });
    expect(response.statusCode).toBe(500);
    expect(response.json<ErrorJson>().error.code).toBe('INTERNAL');
    expect(response.body).not.toContain('hunter2');
    await app.close();
  });
});

describe('production build', () => {
  it('refuses to start on mock storage or mock auth unless mocks are explicitly allowed', async () => {
    const config = loadConfig({
      ...PRODUCTION_WEB,
      LOG_LEVEL: 'silent',
      MOOR_BUILD_TARGET: 'production',
    });
    await expect(buildApp({ config })).rejects.toThrow(MockNotAllowedError);

    const allowed = await buildApp({ config: { ...config, MOOR_ALLOW_MOCKS: true } });
    const health = await allowed.inject({ method: 'GET', url: '/health' });
    expect(health.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    await allowed.close();
  });

  it('treats an unset build target as production, so mocks fail closed', async () => {
    await expect(
      buildApp({ config: loadConfig({ ...PRODUCTION_WEB, LOG_LEVEL: 'silent' }) }),
    ).rejects.toThrow(MockNotAllowedError);
  });
});
