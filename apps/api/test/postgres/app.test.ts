import { connect, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';

import { MockNotAllowedError } from '@moor/shared';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp, loadConfig } from '../../src/index';
import type { AuthProvider } from '../../src/index';
import { ANVIL, MUSD, PRODUCTION_WEB, asAlice, asBob, buildTestApp, testClock } from '../helpers';
import type { ErrorJson } from '../helpers';
import { createTestDatabase } from './database';
import type { TestDatabase } from './database';

function postgresEnv(url: string): NodeJS.ProcessEnv {
  return { STORAGE_DRIVER: 'postgres', DATABASE_URL: url, DB_CONNECT_TIMEOUT_MS: '1000' };
}

describe('API on Postgres storage', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase();
  });
  afterAll(async () => {
    await database.drop();
  });

  it('keeps transactions, history and activity across an app restart', async () => {
    const clock = testClock();
    let app = await buildTestApp({ env: postgresEnv(database.url), clock });
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/quotes/send',
      payload: { chainId: ANVIL, assetId: MUSD, amount: '1000' },
    });
    const created = await app.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: asAlice,
      payload: { kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '1000' },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ transaction: { id: string } }>().transaction;
    const quoted = await app.inject({
      method: 'POST',
      url: `/v1/transactions/${id}/transitions`,
      headers: asAlice,
      payload: { to: 'quoted', quoteId: quote.json<{ quote: { id: string } }>().quote.id },
    });
    expect(quoted.statusCode).toBe(200);
    await app.close();

    app = await buildTestApp({ env: postgresEnv(database.url), clock });
    const stored = await app.inject({
      method: 'GET',
      url: `/v1/transactions/${id}`,
      headers: asAlice,
    });
    expect(stored.json()).toEqual(quoted.json());
    const activity = await app.inject({ method: 'GET', url: '/v1/activity', headers: asAlice });
    expect(activity.json<{ items: { id: string }[] }>().items.map((item) => item.id)).toEqual([
      `${id}.1`,
      `${id}.0`,
    ]);
    const asOther = await app.inject({
      method: 'GET',
      url: `/v1/transactions/${id}`,
      headers: asBob,
    });
    expect(asOther.statusCode).toBe(404);
    await app.close();
  });

  it('answers concurrent transitions with one success and conflicts for the rest', async () => {
    const app = await buildTestApp({ env: postgresEnv(database.url), clock: testClock() });
    const created = await app.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: asBob,
      payload: { kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '5' },
    });
    const { id } = created.json<{ transaction: { id: string } }>().transaction;
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        app.inject({
          method: 'POST',
          url: `/v1/transactions/${id}/transitions`,
          headers: asBob,
          payload: { to: 'cancelled' },
        }),
      ),
    );
    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409, 409]);
    const codes = responses
      .filter((response) => response.statusCode === 409)
      .map((response) => response.json<ErrorJson>().error.code);
    // The losers either saw the record already cancelled or lost the compare-and-set.
    expect(
      codes.every((code) => ['INVALID_TRANSITION', 'TRANSITION_CONFLICT'].includes(code)),
    ).toBe(true);
    const stored = await app.inject({
      method: 'GET',
      url: `/v1/transactions/${id}`,
      headers: asBob,
    });
    expect(stored.json<{ transaction: { history: unknown[] } }>().transaction.history).toHaveLength(
      2,
    );
    await app.close();
  });

  it('refuses to start while migrations are pending', async () => {
    const empty = await createTestDatabase({ migrate: false });
    try {
      await expect(buildTestApp({ env: postgresEnv(empty.url) })).rejects.toThrow(
        /unapplied migrations/,
      );
    } finally {
      await empty.drop();
    }
  });

  it('closes its database pool when the app closes', async () => {
    const connections = async (): Promise<number> => {
      const { rows } = await sql<{ count: string }>`
        SELECT count(*) AS count FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
      `.execute(database.db);
      return Number(rows[0]?.count);
    };
    const before = await connections();
    const app = await buildTestApp({ env: postgresEnv(database.url) });
    await app.inject({ method: 'GET', url: '/v1/transactions', headers: asAlice });
    expect(await connections()).toBeGreaterThan(before);
    await app.close();
    await expect.poll(connections).toBeLessThanOrEqual(before);
  });

  it('refuses Postgres storage of mock records in a production build', async () => {
    const noAuth: AuthProvider = { authenticate: () => Promise.resolve(null) };
    const config = loadConfig({
      ...PRODUCTION_WEB,
      LOG_LEVEL: 'silent',
      MOOR_BUILD_TARGET: 'production',
      ...postgresEnv(database.url),
    });
    await expect(buildApp({ config, auth: noAuth })).rejects.toThrow(MockNotAllowedError);
  });
});

/** A TCP hop between the app and Postgres that a test can cut and restore, to simulate the database going away. */
class Outage {
  readonly #sockets = new Set<Socket>();
  #server: Server | undefined;
  port = 0;

  constructor(private readonly target: { host: string; port: number }) {}

  async restore(): Promise<void> {
    const server = createServer((client) => {
      const upstream = connect(this.target.port, this.target.host);
      for (const socket of [client, upstream]) {
        this.#sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => this.#sockets.delete(socket));
      }
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => server.listen(this.port, '127.0.0.1', resolve));
    const address = server.address();
    if (address && typeof address === 'object') this.port = address.port;
    this.#server = server;
  }

  async cut(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => {
      if (this.#server) this.#server.close(() => resolve());
      else resolve();
    });
    this.#server = undefined;
  }
}

describe('database outage', () => {
  let database: TestDatabase;
  let outage: Outage;
  let app: FastifyInstance;

  beforeAll(async () => {
    database = await createTestDatabase();
    const url = new URL(database.url);
    outage = new Outage({
      host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname,
      port: Number(url.port || 5432),
    });
    await outage.restore();
    url.hostname = '127.0.0.1';
    url.port = String(outage.port);
    app = await buildTestApp({ env: postgresEnv(url.toString()) });
  });
  afterAll(async () => {
    await app.close();
    await outage.cut();
    await database.drop();
  });

  it('reports not ready and answers 503 without leaking details, then recovers', async () => {
    const list = () => app.inject({ method: 'GET', url: '/v1/transactions', headers: asAlice });
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
    expect((await list()).statusCode).toBe(200);

    await outage.cut();
    const ready = await app.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: 'not_ready', checks: { storage: false } });
    const failed = await list();
    expect(failed.statusCode).toBe(503);
    expect(failed.headers['retry-after']).toBe('5');
    expect(failed.json<ErrorJson>().error.code).toBe('SERVICE_UNAVAILABLE');
    expect(failed.body).not.toMatch(/postgres|ECONN|127\.0\.0\.1|moor_test/i);
    // Public routes that never touch the database keep working.
    expect((await app.inject({ method: 'GET', url: '/v1/assets' })).statusCode).toBe(200);
    // Probes skip the session lookup, so a cookie cannot turn liveness into a database call.
    const cookie = `__Host-moor_session=${'a'.repeat(43)}`;
    expect(
      (await app.inject({ method: 'GET', url: '/health', headers: { cookie } })).statusCode,
    ).toBe(200);
    const probe = await app.inject({ method: 'GET', url: '/ready', headers: { cookie } });
    expect(probe.json()).toEqual({ status: 'not_ready', checks: { storage: false } });

    await outage.restore();
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
    expect((await list()).statusCode).toBe(200);
  });
});
