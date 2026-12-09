import { API_ERROR_CODES, API_ROUTES, lifecycleStateSchema } from '@moor/shared';
import type { ApiRouteName, LifecycleState, Transaction } from '@moor/shared';
import { MoorApiClient, MoorApiError, MoorAuthError } from '@moor/sdk';
import type { FastifyInstance } from 'fastify';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ANVIL, ETH, MBTC, MUSD, buildTestApp } from './helpers';
import { createTestDatabase } from './postgres/database';
import type { TestDatabase } from './postgres/database';

const WEB_ORIGIN = 'http://localhost:5173';
const CHAIN_ID = 31337;

/** Field names that would claim something happened on a chain. Phase A never produces any of them. */
const ONCHAIN_FIELDS = [
  'txHash',
  'transactionHash',
  'blockNumber',
  'blockHash',
  'receipt',
  'onchain',
];

interface Exchange {
  route: ApiRouteName;
  status: number;
  body: unknown;
}

function routeOf(method: string, url: URL): ApiRouteName {
  const match = (Object.keys(API_ROUTES) as ApiRouteName[]).find((name) => {
    const route = API_ROUTES[name];
    const pattern = new RegExp(`^${route.path.replace(/:[A-Za-z]+/g, '[^/]+')}$`);
    return route.method === method && pattern.test(url.pathname);
  });
  if (!match) throw new Error(`No shared route for ${method} ${url.pathname}`);
  return match;
}

/**
 * A browser stand-in: keeps the session cookie, sends the web app's Origin, and records every raw exchange so the
 * test can compare what went over the wire with what the SDK handed back.
 */
function recordingBrowserFetch(log: Exchange[]): typeof globalThis.fetch {
  const jar = new Map<string, string>();
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init.headers);
    headers.set('origin', WEB_ORIGIN);
    if (jar.size > 0) {
      headers.set('cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
    }
    const response = await fetch(url, { ...init, headers });
    for (const header of response.headers.getSetCookie()) {
      const [pair = ''] = header.split(';');
      const [name = '', value = ''] = pair.split('=');
      if (value === '' || /max-age=0/i.test(header)) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await response.clone().text();
    log.push({
      route: routeOf(init.method ?? 'GET', url),
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as unknown),
    });
    return response;
  };
}

function findKeys(value: unknown, keys: readonly string[], path = '$'): string[] {
  if (Array.isArray(value))
    return value.flatMap((item, i) => findKeys(item, keys, `${path}[${i}]`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(keys.some((k) => k.toLowerCase() === key.toLowerCase()) ? [`${path}.${key}`] : []),
    ...findKeys(child, keys, `${path}.${key}`),
  ]);
}

async function failure(promise: Promise<unknown>): Promise<MoorApiError> {
  const error = await promise.then(
    () => {
      throw new Error('Expected the call to fail');
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(MoorApiError);
  return error as MoorApiError;
}

/**
 * The whole SDK against the real API on a loopback port, Postgres storage and wallet sign-in, with mock sessions
 * switched off. Every shared route is called at least once, and every raw response body must equal what the SDK
 * returned after validation, so a field the API adds or drops without a shared-schema change fails here.
 */
describe('SDK end to end on Postgres with wallet sign-in', () => {
  const log: Exchange[] = [];
  let database: TestDatabase;
  let app: FastifyInstance;
  let baseUrl: string;
  let client: MoorApiClient;
  let other: MoorApiClient;
  const wallet = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());

  /** Calls through the SDK and checks the value it returns is exactly the body that came over the wire. */
  async function call<T>(promise: Promise<T>): Promise<T> {
    const value = await promise;
    expect(value).toStrictEqual(log.at(-1)?.body);
    return value;
  }

  async function walk(
    transaction: Transaction,
    steps: readonly (LifecycleState | { to: 'quoted'; quoteId: string })[],
  ): Promise<Transaction> {
    let current = transaction;
    for (const step of steps) {
      const body = typeof step === 'string' ? { to: step } : step;
      ({ transaction: current } = await call(client.transitionTransaction(current.id, body)));
      expect(current.state).toBe(body.to);
    }
    return current;
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    app = await buildTestApp({
      env: {
        STORAGE_DRIVER: 'postgres',
        DATABASE_URL: database.url,
        AUTH_ALLOW_MOCK_SESSIONS: 'false',
      },
    });
    baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    client = new MoorApiClient({ baseUrl, fetch: recordingBrowserFetch(log) });
    other = new MoorApiClient({ baseUrl, fetch: recordingBrowserFetch(log) });
  });

  afterAll(async () => {
    await app.close();
    await database.drop();
  });

  it('reports liveness and a ready database', async () => {
    await expect(call(client.health())).resolves.toEqual({ status: 'ok', mock: true });
    await expect(call(client.ready())).resolves.toEqual({
      status: 'ready',
      checks: { storage: true },
    });
  });

  it('lists the catalogue and independent relayers, all marked as test data', async () => {
    const chains = await call(client.listChains());
    expect(chains).toMatchObject({ mock: true });
    expect(chains.items.map((chain) => chain.id)).toEqual([ANVIL]);

    const assets = await call(client.listAssets({ chainId: ANVIL }));
    expect(assets.mock).toBe(true);
    expect(assets.items.map((asset) => asset.id)).toEqual(
      expect.arrayContaining([ETH, MUSD, MBTC]),
    );

    const relayers = await call(client.listRelayers({ chainId: ANVIL }));
    expect(relayers).toMatchObject({ moorOperatesRelayers: false, mock: true });
    expect(relayers.items.length).toBeGreaterThan(0);
    expect(relayers.items.every((relayer) => !relayer.operatedByMoor)).toBe(true);
  });

  it('quotes a send as three separate charges whose protocol fee cannot be collected', async () => {
    const { quote } = await call(
      client.quoteSend({
        chainId: ANVIL,
        assetId: MUSD,
        amount: '1000000',
        relayerId: 'mock-relayer-a',
      }),
    );
    expect(quote).toMatchObject({ kind: 'send', toAssetId: null, mock: true });
    expect(quote.networkGas).toMatchObject({ paidBy: 'user', sponsoredByMoor: false });
    expect(quote.relayerServiceFee).toMatchObject({
      relayerId: 'mock-relayer-a',
      paidTo: 'independentRelayer',
      moorRevenue: false,
      payment: 'not-available',
    });
    expect(quote.protocolFee).toMatchObject({
      amount: '1000',
      bps: 10,
      collection: 'not-available',
      collectionBlockedBy: 'ADR-0011',
    });
    expect(Object.keys(quote)).not.toContain('total');
  });

  it('quotes a swap as three separate charges with no output amount', async () => {
    const { quote } = await call(
      client.quoteSwap({
        chainId: ANVIL,
        fromAssetId: MUSD,
        toAssetId: MBTC,
        amount: '1000000',
        relayerId: 'mock-relayer-a',
      }),
    );
    expect(quote).toMatchObject({ kind: 'swap', assetId: MUSD, toAssetId: MBTC, mock: true });
    expect(quote.networkGas).toMatchObject({ paidBy: 'user', sponsoredByMoor: false });
    expect(quote.relayerServiceFee).toMatchObject({ moorRevenue: false });
    expect(quote.protocolFee).toMatchObject({ amount: '2000', bps: 20 });
    expect(Object.keys(quote)).not.toContain('total');
    expect(Object.keys(quote)).not.toContain('toAmount');
  });

  it('refuses session routes before sign-in', async () => {
    const error = await failure(client.listTransactions());
    expect(error).toBeInstanceOf(MoorAuthError);
    expect(error).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
    await expect(client.getSession()).rejects.toBeInstanceOf(MoorAuthError);
  });

  it('signs in with a wallet signature, step by step and through signIn', async () => {
    const { message, expiresAt } = await call(
      client.requestChallenge({ address: wallet.address, chainId: CHAIN_ID }),
    );
    expect(message).toContain(wallet.address);
    expect(message).toContain(`Chain ID: ${CHAIN_ID}`);
    expect(Date.parse(expiresAt)).toBeGreaterThan(0);

    const signature = await wallet.signMessage({ message });
    const { session } = await call(client.verifySignIn({ message, signature }));
    expect(session).toMatchObject({
      address: wallet.address.toLowerCase(),
      chainId: CHAIN_ID,
      mock: false,
    });
    await expect(call(client.getSession())).resolves.toEqual({ session });

    // The same signed message cannot open a second session.
    const replay = await failure(other.verifySignIn({ message, signature }));
    expect(replay).toMatchObject({ status: 401, code: 'SIGN_IN_FAILED' });

    await call(
      other.signIn({
        address: stranger.address,
        chainId: CHAIN_ID,
        signMessage: (text) => stranger.signMessage({ message: text }),
      }),
    );
  });

  it('walks a send through the lifecycle and records every step', async () => {
    const { transaction: draft } = await call(
      client.createTransaction({ kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '500' }),
    );
    expect(draft).toMatchObject({ state: 'draft', quoteId: null, toAssetId: null, mock: true });

    const { quote } = await call(
      client.quoteSend({ chainId: ANVIL, assetId: MUSD, amount: '500' }),
    );
    const confirmed = await walk(draft, [
      { to: 'quoted', quoteId: quote.id },
      'awaiting-signature',
      'proving',
      'submitted',
      'confirmed',
    ]);
    expect(confirmed).toMatchObject({ quoteId: quote.id, mock: true });

    const { transaction } = await call(client.getTransaction(draft.id));
    expect(transaction).toEqual(confirmed);
    expect(transaction.history.map((entry) => entry.state)).toEqual([
      'draft',
      'quoted',
      'awaiting-signature',
      'proving',
      'submitted',
      'confirmed',
    ]);
  });

  it('walks a swap to a refund and another send to failure', async () => {
    const { transaction: swap } = await call(
      client.createTransaction({
        kind: 'swap',
        chainId: ANVIL,
        assetId: MUSD,
        amount: '900',
        toAssetId: MBTC,
      }),
    );
    expect(swap).toMatchObject({ kind: 'swap', toAssetId: MBTC });
    const { quote } = await call(
      client.quoteSwap({ chainId: ANVIL, fromAssetId: MUSD, toAssetId: MBTC, amount: '900' }),
    );
    await walk(swap, [
      { to: 'quoted', quoteId: quote.id },
      'awaiting-signature',
      'proving',
      'submitted',
      'refunded',
    ]);

    const { transaction: send } = await call(
      client.createTransaction({ kind: 'send', chainId: ANVIL, assetId: ETH, amount: '1' }),
    );
    const { quote: sendQuote } = await call(
      client.quoteSend({ chainId: ANVIL, assetId: ETH, amount: '1' }),
    );
    await walk(send, [
      { to: 'quoted', quoteId: sendQuote.id },
      { to: 'quoted', quoteId: sendQuote.id },
      'awaiting-signature',
      'proving',
      'failed',
    ]);
  });

  it('refuses moves the state machine does not allow, without changing the record', async () => {
    const { transaction: draft } = await call(
      client.createTransaction({ kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '42' }),
    );
    const { quote: swapQuote } = await call(
      client.quoteSwap({ chainId: ANVIL, fromAssetId: MUSD, toAssetId: MBTC, amount: '42' }),
    );

    const cases = [
      [{ to: 'confirmed' }, 409, 'INVALID_TRANSITION'],
      [{ to: 'submitted' }, 409, 'INVALID_TRANSITION'],
      [{ to: 'refunded' }, 409, 'INVALID_TRANSITION'],
      [{ to: 'quoted' }, 400, 'QUOTE_REQUIRED'],
      [{ to: 'quoted', quoteId: 'no-such-quote' }, 404, 'QUOTE_NOT_FOUND'],
      [{ to: 'quoted', quoteId: swapQuote.id }, 400, 'QUOTE_MISMATCH'],
      [{ to: 'cancelled', quoteId: swapQuote.id }, 400, 'QUOTE_NOT_EXPECTED'],
    ] as const;
    for (const [body, status, code] of cases) {
      const error = await failure(client.transitionTransaction(draft.id, body));
      expect(error, JSON.stringify(body)).toMatchObject({ status, code });
    }
    await expect(call(client.getTransaction(draft.id))).resolves.toEqual({ transaction: draft });

    const cancelled = await walk(draft, ['cancelled']);
    for (const to of lifecycleStateSchema.options) {
      const error = await failure(client.transitionTransaction(cancelled.id, { to }));
      expect(error, to).toMatchObject({ status: 409, code: 'INVALID_TRANSITION' });
    }
  });

  it("denies another wallet the user's transactions and activity", async () => {
    const { items } = await call(client.listTransactions());
    const [mine] = items;
    expect(mine).toBeDefined();
    const id = mine?.id ?? '';

    await expect(failure(other.getTransaction(id))).resolves.toMatchObject({ status: 404 });
    await expect(
      failure(other.transitionTransaction(id, { to: 'cancelled' })),
    ).resolves.toMatchObject({ status: 404 });
    await expect(call(other.listTransactions())).resolves.toMatchObject({ items: [] });
    await expect(call(other.listActivity())).resolves.toMatchObject({ items: [] });
    // A cursor from someone else's list is not a way in either.
    await expect(failure(other.listTransactions({ cursor: id }))).resolves.toMatchObject({
      status: 400,
      code: 'INVALID_CURSOR',
    });
  });

  it('pages transactions and activity newest first, matching the records', async () => {
    const all: Transaction[] = [];
    let cursor: string | undefined;
    do {
      const page = await call(client.listTransactions({ limit: 2, cursor }));
      expect(page.items.length).toBeLessThanOrEqual(2);
      all.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(all.map((t) => t.state)).toEqual(['cancelled', 'failed', 'refunded', 'confirmed']);

    const filtered = await call(client.listTransactions({ kind: 'swap' }));
    expect(filtered.items.map((t) => t.kind)).toEqual(['swap']);

    const activity = await call(client.listActivity({ limit: 100 }));
    expect(activity.nextCursor).toBeNull();
    const expected = all
      .flatMap((t) =>
        t.history.map((entry, position) => ({
          id: `${t.id}.${position}`,
          transactionId: t.id,
          kind: t.kind,
          state: entry.state,
          chainId: t.chainId,
          assetId: t.assetId,
          amount: t.amount,
          occurredAt: entry.at,
          mock: true,
        })),
      )
      .sort((a, b) => b.id.localeCompare(a.id));
    expect([...activity.items].sort((a, b) => b.id.localeCompare(a.id))).toEqual(expected);

    const firstPage = await call(client.listActivity({ limit: 3 }));
    const secondPage = await call(
      client.listActivity({ limit: 3, cursor: firstPage.nextCursor ?? undefined }),
    );
    expect([...firstPage.items, ...secondPage.items]).toEqual(activity.items.slice(0, 6));
  });

  it('never claims an onchain result: every record and list is marked as mock', async () => {
    const { items } = await call(client.listTransactions({ limit: 100 }));
    const confirmed = items.filter((t) => t.state === 'confirmed');
    expect(confirmed.length).toBeGreaterThan(0);
    expect(items.every((t) => t.mock)).toBe(true);

    for (const exchange of log) {
      expect(findKeys(exchange.body, ONCHAIN_FIELDS), exchange.route).toEqual([]);
      const body = exchange.body as Record<string, unknown> | null;
      if (body && 'mock' in body) expect(body.mock, exchange.route).toBe(true);
      if (body && 'transaction' in body) {
        expect((body.transaction as Transaction).mock, exchange.route).toBe(true);
      }
    }
  });

  it('ends sessions with logout and revoke-all', async () => {
    await expect(call(client.logout())).resolves.toEqual({ revoked: 1 });
    await expect(client.getSession()).rejects.toBeInstanceOf(MoorAuthError);
    await expect(client.listActivity()).rejects.toMatchObject({ status: 401 });

    await expect(call(other.revokeAllSessions())).resolves.toEqual({ revoked: 1 });
    await expect(other.listTransactions()).rejects.toBeInstanceOf(MoorAuthError);
  });

  it('called every shared route, and every error used a documented code', () => {
    const succeeded = new Set(log.filter((e) => e.status < 300).map((e) => e.route));
    expect([...succeeded].sort()).toEqual(Object.keys(API_ROUTES).sort());

    const codes = log
      .filter((e) => e.status >= 400)
      .map((e) => (e.body as { error: { code: string } }).error.code);
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) expect(API_ERROR_CODES).toContain(code);
  });

  it('documents every status it answered with in the OpenAPI description', async () => {
    const response = await fetch(`${baseUrl}/openapi.json`);
    const document = (await response.json()) as {
      paths: Record<string, Record<string, { responses?: Record<string, unknown> }>>;
    };
    const undocumented = log
      .filter((exchange) => {
        const route = API_ROUTES[exchange.route];
        const path = route.path.replace(/:([A-Za-z]+)/g, '{$1}');
        const responses = document.paths[path]?.[route.method.toLowerCase()]?.responses ?? {};
        return !(String(exchange.status) in responses);
      })
      .map((exchange) => `${exchange.route} ${exchange.status}`);
    expect([...new Set(undocumented)]).toEqual([]);

    // Statuses that come from shared hooks rather than handlers, so this test cannot provoke them all.
    for (const [name, route] of Object.entries(API_ROUTES)) {
      const path = route.path.replace(/:([A-Za-z]+)/g, '{$1}');
      const statuses = Object.keys(
        document.paths[path]?.[route.method.toLowerCase()]?.responses ?? {},
      );
      const expected = [
        '500',
        ...(route.path.startsWith('/v1/') ? ['429', '503'] : []),
        ...(route.method === 'POST' ? ['400', '403', '413', '415'] : []),
      ];
      expect(statuses, name).toEqual(expect.arrayContaining(expected));
    }
  });
});
