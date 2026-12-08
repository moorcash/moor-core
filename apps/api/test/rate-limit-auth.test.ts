import { MockNotAllowedError } from '@moor/shared';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';

import { InMemoryRateLimiter, createMockAuthProvider } from '../src/index';
import type { AuthProvider } from '../src/index';
import { asAlice, buildTestApp } from './helpers';
import type { ErrorJson } from './helpers';

describe('InMemoryRateLimiter', () => {
  it('allows up to the limit per window, then resets', async () => {
    let now = 0;
    const limiter = new InMemoryRateLimiter(2, 1_000, () => now);
    expect((await limiter.consume('a')).allowed).toBe(true);
    expect((await limiter.consume('a')).remaining).toBe(0);
    const third = await limiter.consume('a');
    expect(third).toMatchObject({ allowed: false, remaining: 0, resetInMs: 1_000 });
    expect((await limiter.consume('b')).allowed).toBe(true);

    now = 1_000;
    expect((await limiter.consume('a')).allowed).toBe(true);
  });

  it('keeps memory bounded under many distinct clients', async () => {
    let now = 0;
    const limiter = new InMemoryRateLimiter(1, 1_000, () => now, 3);
    for (const key of ['a', 'b', 'c', 'd', 'e']) await limiter.consume(key);
    expect(limiter.trackedKeys).toBe(3);
    // The newest clients keep their spent counts; only the oldest were dropped.
    expect((await limiter.consume('e')).allowed).toBe(false);

    now = 1_000;
    await limiter.consume('f');
    expect(limiter.trackedKeys).toBe(1);
  });
});

describe('rate limit hook', () => {
  it('answers 429 with Retry-After once the limit is spent, and never throttles probes', async () => {
    const app = await buildTestApp({ rateLimiter: new InMemoryRateLimiter(2, 60_000) });
    const first = await app.inject({ method: 'GET', url: '/v1/assets' });
    expect(first.headers['ratelimit-limit']).toBe('2');
    await app.inject({ method: 'GET', url: '/v1/assets' });

    const limited = await app.inject({ method: 'GET', url: '/v1/assets' });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
    expect(limited.json<ErrorJson>().error.code).toBe('RATE_LIMITED');

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    await app.close();
  });
});

describe('mock auth provider', () => {
  const provider = createMockAuthProvider({ target: 'preview' });
  const requestWith = (authorization?: string): FastifyRequest =>
    ({ headers: authorization === undefined ? {} : { authorization } }) as FastifyRequest;

  it.each([
    [undefined, null],
    ['Bearer alice', null],
    ['MockSession ', null],
    ['MockSession has spaces', null],
    ['MockSession alice', { subject: 'alice', mock: true }],
  ])('maps %s to %j', async (header, session) => {
    expect(await provider.authenticate(requestWith(header))).toEqual(session);
  });

  it('refuses to load in a production build', () => {
    expect(() => createMockAuthProvider({ target: 'production' })).toThrow(MockNotAllowedError);
  });
});

describe('pluggable auth', () => {
  it('uses an injected provider instead of the mock', async () => {
    const auth: AuthProvider = {
      authenticate: (request) =>
        Promise.resolve(
          request.headers['x-test-user'] === 'carol' ? { subject: 'carol', mock: false } : null,
        ),
    };
    const app = await buildTestApp({ auth });
    const mockHeader = await app.inject({ method: 'GET', url: '/v1/activity', headers: asAlice });
    expect(mockHeader.statusCode).toBe(401);
    expect(mockHeader.json<ErrorJson>().error.code).toBe('UNAUTHENTICATED');

    const custom = await app.inject({
      method: 'GET',
      url: '/v1/activity',
      headers: { 'x-test-user': 'carol' },
    });
    expect(custom.statusCode).toBe(200);
    await app.close();
  });
});
