import { createHash, randomUUID } from 'node:crypto';

import { API_ROUTES, MockNotAllowedError } from '@moor/shared';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  InMemoryRateLimiter,
  SIWE_STATEMENT,
  buildApp,
  createInMemoryRepositories,
  createPostgresRepositories,
  loadConfig,
} from '../src/index';
import type { Repositories } from '../src/index';
import { ANVIL, MUSD, PRODUCTION_WEB, buildTestApp, testClock } from './helpers';
import type { ErrorJson, TestClock } from './helpers';
import { createTestDatabase } from './postgres/database';
import type { TestDatabase } from './postgres/database';

const WEB = 'http://localhost:5173';
const COOKIE = '__Host-moor_session';
const MINUTE = 60_000;

interface InjectCookie {
  name: string;
  value: string;
  maxAge?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  path?: string;
  domain?: string;
}

/** Test wallets with keys generated for this run only; they never hold anything. */
const newWallet = (): PrivateKeyAccount => privateKeyToAccount(generatePrivateKey());

describe.each(['memory', 'postgres'] as const)('wallet sign-in (%s storage)', (driver) => {
  let database: TestDatabase | undefined;
  let repositories: Repositories;
  let clock: TestClock;
  let app: FastifyInstance;
  const extraApps: FastifyInstance[] = [];

  beforeAll(async () => {
    if (driver === 'postgres') {
      database = await createTestDatabase();
      repositories = await createPostgresRepositories({
        policy: { target: 'preview' },
        connectionString: database.url,
      });
    } else {
      repositories = createInMemoryRepositories({ target: 'preview' });
    }
  });

  afterAll(async () => {
    await repositories.close?.();
    await database?.drop();
  });

  beforeEach(async (context) => {
    // Fresh ids: every test writes to the same store.
    clock = { ...testClock(), newId: () => randomUUID() };
    app = await appOnSharedStore();
    context.onTestFinished(async () => {
      await Promise.all([app, ...extraApps.splice(0)].map((instance) => instance.close()));
    });
  });

  /** An app on the shared store, so a test can change configuration between issuing and checking a challenge. */
  function appOnSharedStore(env: NodeJS.ProcessEnv = {}): Promise<FastifyInstance> {
    return buildTestApp({
      repositories,
      clock,
      env: { AUTH_ALLOW_MOCK_SESSIONS: 'false', ...env },
    });
  }

  async function appWith(env: NodeJS.ProcessEnv): Promise<FastifyInstance> {
    const instance = await appOnSharedStore(env);
    extraApps.push(instance);
    return instance;
  }

  async function challenge(
    wallet: PrivateKeyAccount,
    chainId = 31337,
    target = app,
  ): Promise<string> {
    const response = await target.inject({
      method: 'POST',
      url: '/v1/auth/challenge',
      headers: { origin: WEB },
      payload: { address: wallet.address, chainId },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ message: string }>().message;
  }

  function verify(message: string, signature: string, cookie?: string, target = app) {
    return target.inject({
      method: 'POST',
      url: '/v1/auth/verify',
      headers: { origin: WEB, ...(cookie ? { cookie: `${COOKIE}=${cookie}` } : {}) },
      payload: { message, signature },
    });
  }

  async function signIn(wallet: PrivateKeyAccount, cookie?: string): Promise<string> {
    const message = await challenge(wallet);
    const response = await verify(message, await wallet.signMessage({ message }), cookie);
    expect(response.statusCode).toBe(200);
    const issued = (response.cookies as InjectCookie[]).find((c) => c.name === COOKIE);
    expect(issued).toBeDefined();
    return issued?.value ?? '';
  }

  function withCookie(token: string) {
    return { origin: WEB, cookie: `${COOKIE}=${token}` };
  }

  function getSession(token: string) {
    return app.inject({ method: 'GET', url: '/v1/auth/session', headers: withCookie(token) });
  }

  function expectSignInFailed(response: { statusCode: number; json: <T>() => T; headers: object }) {
    expect(response.statusCode).toBe(401);
    expect(response.json<ErrorJson>().error.code).toBe('SIGN_IN_FAILED');
    expect(response.headers).not.toHaveProperty('set-cookie');
  }

  it('signs in with a wallet signature and sets a hardened session cookie', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    expect(message).toContain(
      `localhost:5173 wants you to sign in with your Ethereum account:\n${wallet.address}`,
    );
    expect(message).toContain(SIWE_STATEMENT);
    expect(message).toContain(`URI: ${WEB}`);
    expect(message).toContain('Chain ID: 31337');
    expect(message).toContain('Expiration Time: 2026-12-08T10:05:00.000Z');

    const response = await verify(message, await wallet.signMessage({ message }));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      session: {
        address: wallet.address.toLowerCase(),
        chainId: 31337,
        expiresAt: '2026-12-08T22:00:00.000Z',
        mock: false,
      },
    });
    const cookies = response.cookies as InjectCookie[];
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatchObject({
      name: COOKIE,
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: 43_200,
    });
    expect(cookies[0]?.domain).toBeUndefined();
    expect(cookies[0]?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The token is never echoed in the body.
    expect(response.body).not.toContain(cookies[0]?.value);

    const session = await getSession(cookies[0]?.value ?? '');
    expect(session.statusCode).toBe(200);
    expect(session.json<{ session: { address: string } }>().session.address).toBe(
      wallet.address.toLowerCase(),
    );
  });

  it('accepts an all-lowercase address and refuses a mixed-case one with a bad checksum', async () => {
    const wallet = newWallet();
    const lower = await app.inject({
      method: 'POST',
      url: '/v1/auth/challenge',
      headers: { origin: WEB },
      payload: { address: wallet.address.toLowerCase(), chainId: 31337 },
    });
    expect(lower.statusCode).toBe(200);

    const flipped = wallet.address.replace(/[a-f]/, (c) => c.toUpperCase());
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/auth/challenge',
      headers: { origin: WEB },
      payload: { address: flipped, chainId: 31337 },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('refuses an invalid signature', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    const signature = await wallet.signMessage({ message });
    const flipped = `${signature.slice(0, 10)}${signature[10] === '0' ? '1' : '0'}${signature.slice(11)}`;
    expectSignInFailed(await verify(message, flipped));
  });

  it('refuses a signature from another address', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    expectSignInFailed(await verify(message, await newWallet().signMessage({ message })));
  });

  it('refuses a smart-contract wallet signature, since no RPC is configured to check it', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    const signature = await wallet.signMessage({ message });
    expectSignInFailed(await verify(message, `${signature}${'ab'.repeat(64)}`));
  });

  it.each([
    ['domain', (m: string) => m.replace('localhost:5173 wants', 'evil.example wants')],
    ['URI', (m: string) => m.replace(`URI: ${WEB}`, 'URI: https://evil.example')],
    ['chain id', (m: string) => m.replace('Chain ID: 31337', 'Chain ID: 1')],
    ['version', (m: string) => m.replace('Version: 1', 'Version: 2')],
    ['expiry', (m: string) => m.replace('2026-12-08T10:05:00.000Z', '2027-12-08T10:05:00.000Z')],
    ['statement', (m: string) => m.replace(SIWE_STATEMENT, 'Approve everything.')],
  ])(
    'refuses a message with a changed %s, even when signed by the right wallet',
    async (_field, tamper) => {
      const wallet = newWallet();
      const tampered = tamper(await challenge(wallet));
      expectSignInFailed(await verify(tampered, await wallet.signMessage({ message: tampered })));
    },
  );

  it('refuses a challenge when the configured domain or URI has changed since it was issued', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    const moved = await appWith({ SIWE_DOMAIN: 'app.example', SIWE_URI: 'https://app.example' });
    expectSignInFailed(
      await verify(message, await wallet.signMessage({ message }), undefined, moved),
    );
  });

  it('refuses an unsupported chain at challenge time and a chain dropped from the allowlist', async () => {
    const wallet = newWallet();
    const unsupported = await app.inject({
      method: 'POST',
      url: '/v1/auth/challenge',
      headers: { origin: WEB },
      payload: { address: wallet.address, chainId: 1 },
    });
    expect(unsupported.statusCode).toBe(400);
    expect(unsupported.json<ErrorJson>().error.code).toBe('UNSUPPORTED_CHAIN');

    const message = await challenge(wallet);
    const narrowed = await appWith({ SIWE_CHAIN_IDS: '4663' });
    expectSignInFailed(
      await verify(message, await wallet.signMessage({ message }), undefined, narrowed),
    );
  });

  it('refuses an expired challenge', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    const signature = await wallet.signMessage({ message });
    clock.advance(5 * MINUTE);
    expectSignInFailed(await verify(message, signature));
  });

  it('refuses a replayed message: each nonce signs in once', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    const signature = await wallet.signMessage({ message });
    expect((await verify(message, signature)).statusCode).toBe(200);
    expectSignInFailed(await verify(message, signature));
  });

  it('burns the nonce on a failed attempt, so it cannot be retried', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    expectSignInFailed(await verify(message, await newWallet().signMessage({ message })));
    expectSignInFailed(await verify(message, await wallet.signMessage({ message })));
  });

  it('opens exactly one session when the same signed message arrives twice at once', async () => {
    const wallet = newWallet();
    const message = await challenge(wallet);
    const signature = await wallet.signMessage({ message });
    const results = await Promise.all(Array.from({ length: 4 }, () => verify(message, signature)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401, 401, 401]);
  });

  it('refuses an unknown nonce and a message that is not EIP-4361', async () => {
    const wallet = newWallet();
    const message = (await challenge(wallet)).replace(/Nonce: \w+/, `Nonce: ${'a'.repeat(96)}`);
    expectSignInFailed(await verify(message, await wallet.signMessage({ message })));
    expectSignInFailed(await verify('hello', await wallet.signMessage({ message: 'hello' })));
  });

  it('lets nobody lock an address out by requesting challenges for it', async () => {
    const victim = newWallet();
    // Anyone may ask for a challenge for any address; only the per-client sign-in limit bounds that.
    const other = await appWith({});
    for (let i = 0; i < 8; i += 1) await challenge(victim, 31337, other);
    await signIn(victim);
  });

  it('ends a session after the idle timeout, and keeps an active one alive', async () => {
    const token = await signIn(newWallet());
    clock.advance(20 * MINUTE);
    expect((await getSession(token)).statusCode).toBe(200);
    clock.advance(20 * MINUTE);
    expect((await getSession(token)).statusCode).toBe(200);
    clock.advance(30 * MINUTE);
    const idle = await getSession(token);
    expect(idle.statusCode).toBe(401);
    expect(idle.json<ErrorJson>().error.code).toBe('UNAUTHENTICATED');
  });

  it('keeps an active session alive under a short idle timeout', async () => {
    const short = await appWith({ SESSION_IDLE_TTL_MS: String(MINUTE) });
    const wallet = newWallet();
    const message = await challenge(wallet, 31337, short);
    const signedIn = await verify(message, await wallet.signMessage({ message }), undefined, short);
    const token = (signedIn.cookies as InjectCookie[]).find((c) => c.name === COOKIE)?.value ?? '';
    const session = () =>
      short.inject({ method: 'GET', url: '/v1/auth/session', headers: withCookie(token) });
    // Requests 40 s apart: with a fixed 60 s touch interval the third would find the session idle.
    for (let i = 0; i < 5; i += 1) {
      clock.advance(40_000);
      expect((await session()).statusCode).toBe(200);
    }
    clock.advance(MINUTE);
    expect((await session()).statusCode).toBe(401);
  });

  it('ends a session at its absolute expiry, however active it is', async () => {
    const token = await signIn(newWallet());
    for (let elapsed = 0; elapsed < 12 * 60; elapsed += 25) {
      expect((await getSession(token)).statusCode).toBe(200);
      clock.advance(25 * MINUTE);
    }
    expect((await getSession(token)).statusCode).toBe(401);
  });

  it('logs out: the session is revoked and the cookie cleared', async () => {
    const token = await signIn(newWallet());
    const logout = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: withCookie(token),
    });
    expect(logout.statusCode).toBe(200);
    expect(logout.json()).toEqual({ revoked: 1 });
    expect(logout.cookies as InjectCookie[]).toEqual([
      expect.objectContaining({ name: COOKIE, value: '', maxAge: 0 }),
    ]);
    expect((await getSession(token)).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/activity', headers: withCookie(token) }))
        .statusCode,
    ).toBe(401);
  });

  it('revokes every session of the address, on every device, and no one else', async () => {
    const wallet = newWallet();
    const laptop = await signIn(wallet);
    const phone = await signIn(wallet);
    const someoneElse = await signIn(newWallet());

    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/sessions/revoke-all',
      headers: withCookie(phone),
    });
    expect(response.json()).toEqual({ revoked: 2 });
    expect((await getSession(laptop)).statusCode).toBe(401);
    expect((await getSession(phone)).statusCode).toBe(401);
    expect((await getSession(someoneElse)).statusCode).toBe(200);
  });

  it('rotates the token on sign-in: the previous session of the browser is revoked', async () => {
    const wallet = newWallet();
    const first = await signIn(wallet);
    const second = await signIn(wallet, first);
    expect(second).not.toBe(first);
    expect((await getSession(first)).statusCode).toBe(401);
    expect((await getSession(second)).statusCode).toBe(200);
  });

  it('refuses a made-up or malformed session token', async () => {
    expect((await getSession('A'.repeat(43))).statusCode).toBe(401);
    expect((await getSession('not a token')).statusCode).toBe(401);
  });

  it('answers 401 on every session route without a session', async () => {
    const sessionRoutes = Object.entries(API_ROUTES).filter(([, route]) => 'session' in route);
    expect(sessionRoutes.length).toBeGreaterThan(5);
    for (const [name, route] of sessionRoutes) {
      const response = await app.inject({
        method: route.method,
        url: route.path.replace(':id', 'id-0001'),
        headers: { origin: WEB },
        ...(route.method === 'POST' ? { payload: {} } : {}),
      });
      expect(response.statusCode, name).toBe(401);
    }
  });

  it('scopes data to the signed-in address: another wallet sees none of it', async () => {
    const alice = await signIn(newWallet());
    const bob = await signIn(newWallet());
    const created = await app.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: withCookie(alice),
      payload: { kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '1000' },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ transaction: { id: string } }>().transaction;

    const own = await app.inject({
      method: 'GET',
      url: `/v1/transactions/${id}`,
      headers: withCookie(alice),
    });
    expect(own.statusCode).toBe(200);

    const foreign = await app.inject({
      method: 'GET',
      url: `/v1/transactions/${id}`,
      headers: withCookie(bob),
    });
    expect(foreign.statusCode).toBe(404);
    const transition = await app.inject({
      method: 'POST',
      url: `/v1/transactions/${id}/transitions`,
      headers: withCookie(bob),
      payload: { to: 'cancelled' },
    });
    expect(transition.statusCode).toBe(404);
    const list = await app.inject({
      method: 'GET',
      url: '/v1/transactions',
      headers: withCookie(bob),
    });
    expect(list.json<{ items: unknown[] }>().items).toEqual([]);
    const activity = await app.inject({
      method: 'GET',
      url: '/v1/activity',
      headers: withCookie(bob),
    });
    expect(activity.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it('refuses the mock session header unless mock sessions are enabled', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/activity',
      headers: { authorization: 'MockSession alice' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('refuses state-changing requests with the cookie from a foreign or missing origin', async () => {
    const token = await signIn(newWallet());
    const payload = { kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '1000' };
    const cookie = `${COOKIE}=${token}`;

    const foreign = await app.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: { cookie, origin: 'https://evil.example' },
      payload,
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json<ErrorJson>().error.code).toBe('CSRF_REJECTED');

    const missing = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { cookie },
    });
    expect(missing.statusCode).toBe(403);
    expect((await getSession(token)).statusCode).toBe(200);

    const form = await app.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: { cookie, origin: WEB, 'content-type': 'text/plain' },
      payload: JSON.stringify(payload),
    });
    expect(form.statusCode).toBe(415);

    const allowed = await app.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: withCookie(token),
      payload,
    });
    expect(allowed.statusCode).toBe(201);
  });

  it('refuses key material on the sign-in routes', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/verify',
      headers: { origin: WEB },
      payload: { message: 'x', signature: '0x00', privateKey: generatePrivateKey() },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<ErrorJson>().error.code).toBe('KEY_MATERIAL_REJECTED');
  });

  it.runIf(driver === 'postgres')(
    'stores only the hash of the session token, and prunes ended sign-ins and unused accounts',
    async () => {
      const db = database?.db;
      if (!db) throw new Error('no database');
      const rowsFor = async (wallet: PrivateKeyAccount) => {
        const address = wallet.address.toLowerCase();
        const subject = `evm:${address}`;
        const { rows } = await sql<{ challenges: number; sessions: number; accounts: number }>`
          SELECT (SELECT count(*) FROM auth_challenges WHERE address = ${address})::int AS challenges,
                 (SELECT count(*) FROM sessions WHERE subject = ${subject})::int AS sessions,
                 (SELECT count(*) FROM accounts WHERE subject = ${subject})::int AS accounts
        `.execute(db);
        return rows[0];
      };

      const trader = newWallet();
      const traderToken = await signIn(trader);
      const created = await app.inject({
        method: 'POST',
        url: '/v1/transactions',
        headers: withCookie(traderToken),
        payload: { kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '1000' },
      });
      expect(created.statusCode).toBe(201);
      const visitor = newWallet();
      const token = await signIn(visitor);
      const leaver = newWallet();
      const leaverToken = await signIn(leaver);
      await app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        headers: withCookie(leaverToken),
      });

      const hash = createHash('sha256').update(token).digest();
      const { rows } = await sql<{ token_hash: Buffer }>`SELECT token_hash FROM sessions`.execute(
        db,
      );
      expect(rows.some((row) => row.token_hash.equals(hash))).toBe(true);
      const dump = await sql<{ dump: string }>`
        SELECT (SELECT string_agg(s::text, ' ') FROM sessions s) ||
               (SELECT string_agg(c::text, ' ') FROM auth_challenges c) AS dump
      `.execute(db);
      expect(dump.rows[0]?.dump).not.toContain(token);

      // Used challenges and revoked sessions go at once, with an account left with nothing.
      await repositories.auth.prune(clock.now(), 30 * MINUTE);
      expect(await rowsFor(visitor)).toEqual({ challenges: 0, sessions: 1, accounts: 1 });
      expect(await rowsFor(leaver)).toEqual({ challenges: 0, sessions: 0, accounts: 0 });

      // Idle sessions go too. An account that still owns a transaction stays, with the transaction.
      clock.advance(30 * MINUTE);
      await repositories.auth.prune(clock.now(), 30 * MINUTE);
      expect(await rowsFor(visitor)).toEqual({ challenges: 0, sessions: 0, accounts: 0 });
      expect(await rowsFor(trader)).toEqual({ challenges: 0, sessions: 0, accounts: 1 });
      const { id } = created.json<{ transaction: { id: string } }>().transaction;
      const kept = await sql`SELECT id FROM transactions WHERE id = ${id}`.execute(db);
      expect(kept.rows).toHaveLength(1);
    },
  );
});

describe('sign-in configuration', () => {
  it('rate-limits the sign-in routes more tightly than the rest', async () => {
    const app = await buildTestApp({ signInRateLimiter: new InMemoryRateLimiter(2, 60_000) });
    const challenge = () =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/challenge',
        headers: { origin: WEB },
        payload: { address: newWallet().address, chainId: 31337 },
      });
    expect((await challenge()).statusCode).toBe(200);
    expect((await challenge()).statusCode).toBe(200);
    const limited = await challenge();
    expect(limited.statusCode).toBe(429);
    expect(limited.json<ErrorJson>().error.code).toBe('RATE_LIMITED');
    expect((await app.inject({ method: 'GET', url: '/v1/assets' })).statusCode).toBe(200);
    await app.close();
  });

  it('drops Secure and the __Host- prefix only for a localhost preview, when asked', async () => {
    const app = await buildTestApp({ env: { SESSION_COOKIE_SECURE: 'false' } });
    const wallet = newWallet();
    const challenge = await app.inject({
      method: 'POST',
      url: '/v1/auth/challenge',
      headers: { origin: WEB },
      payload: { address: wallet.address, chainId: 31337 },
    });
    const { message } = challenge.json<{ message: string }>();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/verify',
      headers: { origin: WEB },
      payload: { message, signature: await wallet.signMessage({ message }) },
    });
    expect(response.cookies as InjectCookie[]).toEqual([
      expect.objectContaining({ name: 'moor_session', httpOnly: true, sameSite: 'Strict' }),
    ]);
    expect((response.cookies as InjectCookie[])[0]?.secure).toBeFalsy();
    await app.close();

    expect(() =>
      loadConfig({
        MOOR_BUILD_TARGET: 'preview',
        SESSION_COOKIE_SECURE: 'false',
        SIWE_DOMAIN: 'app.example',
        SIWE_URI: 'https://app.example',
      }),
    ).toThrow(/SESSION_COOKIE_SECURE/);
    expect(() =>
      loadConfig({ MOOR_BUILD_TARGET: 'production', SESSION_COOKIE_SECURE: 'false' }),
    ).toThrow(/SESSION_COOKIE_SECURE/);
  });

  it('checks that the URI belongs to the domain and the idle timeout fits the session', () => {
    expect(() => loadConfig({ SIWE_URI: 'https://other.example' })).toThrow(/SIWE_URI/);
    expect(() => loadConfig({ SESSION_TTL_MS: '600000', SESSION_IDLE_TTL_MS: '900000' })).toThrow(
      /SESSION_IDLE_TTL_MS/,
    );
  });

  it('refuses mock sessions in a production build', async () => {
    const config = loadConfig({
      ...PRODUCTION_WEB,
      LOG_LEVEL: 'silent',
      MOOR_BUILD_TARGET: 'production',
      AUTH_ALLOW_MOCK_SESSIONS: 'true',
    });
    await expect(
      buildApp({ config, repositories: createInMemoryRepositories({ target: 'preview' }) }),
    ).rejects.toThrow(MockNotAllowedError);
  });
});
