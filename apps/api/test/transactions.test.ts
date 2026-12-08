import {
  listActivityResponseSchema,
  listTransactionsResponseSchema,
  transactionResponseSchema,
} from '@moor/shared';
import type { Transaction } from '@moor/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ANVIL, MBTC, MUSD, asAlice, asBob, buildTestApp, testClock } from './helpers';
import type { ErrorJson, TestClock } from './helpers';

let app: FastifyInstance;
let clock: TestClock;

beforeEach(async () => {
  clock = testClock();
  app = await buildTestApp({ clock });
});

afterEach(async () => {
  await app.close();
});

async function draft(
  payload: Record<string, unknown> = {},
  headers: Record<string, string> = asAlice,
): Promise<Transaction> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/transactions',
    headers,
    payload: { kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '5000', ...payload },
  });
  expect(response.statusCode).toBe(201);
  return transactionResponseSchema.parse(response.json()).transaction;
}

async function sendQuoteId(amount = '5000'): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/quotes/send',
    payload: { chainId: ANVIL, assetId: MUSD, amount },
  });
  return response.json<{ quote: { id: string } }>().quote.id;
}

function transition(id: string, payload: Record<string, unknown>, headers = asAlice) {
  return app.inject({
    method: 'POST',
    url: `/v1/transactions/${id}/transitions`,
    headers,
    payload,
  });
}

describe('authentication', () => {
  it.each([
    ['POST', '/v1/transactions'],
    ['GET', '/v1/transactions'],
    ['GET', '/v1/transactions/abc'],
    ['POST', '/v1/transactions/abc/transitions'],
    ['GET', '/v1/activity'],
  ] as const)('%s %s needs a session', async (method, url) => {
    const response = await app.inject(
      method === 'POST' ? { method, url, payload: {} } : { method, url },
    );
    expect(response.statusCode).toBe(401);
    expect(response.json<ErrorJson>().error.code).toBe('UNAUTHENTICATED');
  });
});

describe('POST /v1/transactions', () => {
  it('creates a mock draft with its first history entry', async () => {
    const transaction = await draft();
    expect(transaction).toMatchObject({
      kind: 'send',
      state: 'draft',
      chainId: ANVIL,
      assetId: MUSD,
      amount: '5000',
      toAssetId: null,
      quoteId: null,
      history: [{ state: 'draft', at: '2026-12-08T10:00:00.000Z' }],
      createdAt: '2026-12-08T10:00:00.000Z',
      mock: true,
    });
  });

  it('creates a swap draft with an output asset', async () => {
    const transaction = await draft({ kind: 'swap', toAssetId: MBTC });
    expect(transaction.toAssetId).toBe(MBTC);
  });

  it.each([
    [{ kind: 'receive' }, 'VALIDATION_FAILED'],
    [{ kind: 'swap' }, 'VALIDATION_FAILED'],
    [{ toAssetId: MBTC }, 'VALIDATION_FAILED'],
    [{ amount: '0' }, 'VALIDATION_FAILED'],
    [{ id: 'chosen-by-client' }, 'VALIDATION_FAILED'],
    [{ kind: 'swap', toAssetId: MUSD }, 'SAME_ASSET'],
    [
      { kind: 'swap', toAssetId: 'eip155:31337/erc20:0x2000000000000000000000000000000000000000' },
      'UNSUPPORTED_ASSET',
    ],
    [{ chainId: 'eip155:1', assetId: 'eip155:1/native' }, 'UNSUPPORTED_CHAIN'],
  ])('rejects %j with %s', async (change, code) => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: asAlice,
      payload: { kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '5000', ...change },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<ErrorJson>().error.code).toBe(code);
  });
});

describe('GET /v1/transactions/:id', () => {
  it("returns the caller's transaction", async () => {
    const created = await draft();
    const response = await app.inject({
      method: 'GET',
      url: `/v1/transactions/${created.id}`,
      headers: asAlice,
    });
    expect(response.statusCode).toBe(200);
    expect(transactionResponseSchema.parse(response.json()).transaction).toEqual(created);
  });

  it("hides another caller's transaction behind a 404", async () => {
    const created = await draft();
    const response = await app.inject({
      method: 'GET',
      url: `/v1/transactions/${created.id}`,
      headers: asBob,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json<ErrorJson>().error.code).toBe('NOT_FOUND');
  });

  it('rejects an id with unsafe characters', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/transactions/a.b',
      headers: asAlice,
    });
    expect(response.statusCode).toBe(400);
  });
});

describe('GET /v1/transactions', () => {
  it('lists newest first, filters, and pages with a cursor', async () => {
    const first = await draft();
    const second = await draft({ kind: 'deposit' });
    const third = await draft();
    await draft({}, asBob);

    const all = await app.inject({ method: 'GET', url: '/v1/transactions', headers: asAlice });
    const allBody = listTransactionsResponseSchema.parse(all.json());
    expect(allBody.items.map((tx) => tx.id)).toEqual([third.id, second.id, first.id]);
    expect(allBody).toMatchObject({ mock: true, nextCursor: null });

    const sends = await app.inject({
      method: 'GET',
      url: '/v1/transactions?kind=send',
      headers: asAlice,
    });
    expect(sends.json<{ items: Transaction[] }>().items.map((tx) => tx.id)).toEqual([
      third.id,
      first.id,
    ]);

    const page1 = await app.inject({
      method: 'GET',
      url: '/v1/transactions?limit=2',
      headers: asAlice,
    });
    const page1Body = listTransactionsResponseSchema.parse(page1.json());
    expect(page1Body.items).toHaveLength(2);
    expect(page1Body.nextCursor).toBe(second.id);

    const page2 = await app.inject({
      method: 'GET',
      url: `/v1/transactions?limit=2&cursor=${page1Body.nextCursor ?? ''}`,
      headers: asAlice,
    });
    const page2Body = listTransactionsResponseSchema.parse(page2.json());
    expect(page2Body.items.map((tx) => tx.id)).toEqual([first.id]);
    expect(page2Body.nextCursor).toBeNull();
  });

  it('filters by state', async () => {
    const created = await draft();
    await draft();
    await transition(created.id, { to: 'cancelled' });
    const response = await app.inject({
      method: 'GET',
      url: '/v1/transactions?state=cancelled',
      headers: asAlice,
    });
    expect(response.json<{ items: Transaction[] }>().items.map((tx) => tx.id)).toEqual([
      created.id,
    ]);
  });

  it.each([
    ['cursor=unknown', 'INVALID_CURSOR'],
    ['limit=0', 'VALIDATION_FAILED'],
    ['limit=101', 'VALIDATION_FAILED'],
    ['state=paused', 'VALIDATION_FAILED'],
  ])('rejects ?%s with %s', async (query, code) => {
    const response = await app.inject({
      method: 'GET',
      url: `/v1/transactions?${query}`,
      headers: asAlice,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<ErrorJson>().error.code).toBe(code);
  });
});

describe('POST /v1/transactions/:id/transitions', () => {
  it('walks a send through the shared lifecycle', async () => {
    const created = await draft();
    const quoteId = await sendQuoteId();

    const steps: [Record<string, unknown>, string][] = [
      [{ to: 'quoted', quoteId }, 'quoted'],
      [{ to: 'awaiting-signature' }, 'awaiting-signature'],
      [{ to: 'proving' }, 'proving'],
      [{ to: 'submitted' }, 'submitted'],
      [{ to: 'confirmed' }, 'confirmed'],
    ];
    let latest: Transaction = created;
    for (const [payload, state] of steps) {
      clock.advance(1_000);
      const response = await transition(created.id, payload);
      expect(response.statusCode).toBe(200);
      latest = transactionResponseSchema.parse(response.json()).transaction;
      expect(latest.state).toBe(state);
    }
    expect(latest.quoteId).toBe(quoteId);
    expect(latest.history.map((change) => change.state)).toEqual([
      'draft',
      'quoted',
      'awaiting-signature',
      'proving',
      'submitted',
      'confirmed',
    ]);
    expect(latest.updatedAt).toBe('2026-12-08T10:00:05.000Z');
  });

  it.each([
    [{ to: 'confirmed' }, 409, 'INVALID_TRANSITION'],
    [{ to: 'refunded' }, 409, 'INVALID_TRANSITION'],
    [{ to: 'draft' }, 409, 'INVALID_TRANSITION'],
    [{ to: 'quoted' }, 400, 'QUOTE_REQUIRED'],
    [{ to: 'quoted', quoteId: 'missing' }, 404, 'QUOTE_NOT_FOUND'],
    [{ to: 'cancelled', quoteId: 'any' }, 400, 'QUOTE_NOT_EXPECTED'],
    [{ to: 'flying' }, 400, 'VALIDATION_FAILED'],
    [{}, 400, 'VALIDATION_FAILED'],
  ])('rejects %j from draft with %i %s', async (payload, status, code) => {
    const created = await draft();
    const response = await transition(created.id, payload);
    expect(response.statusCode).toBe(status);
    expect(response.json<ErrorJson>().error.code).toBe(code);
  });

  it('rejects a quote that does not match the transaction', async () => {
    const created = await draft({ amount: '5000' });
    const quoteId = await sendQuoteId('9999');
    const response = await transition(created.id, { to: 'quoted', quoteId });
    expect(response.statusCode).toBe(400);
    expect(response.json<ErrorJson>().error.code).toBe('QUOTE_MISMATCH');
  });

  it('rejects an expired quote', async () => {
    const created = await draft();
    const quoteId = await sendQuoteId();
    clock.advance(60_000);
    const response = await transition(created.id, { to: 'quoted', quoteId });
    expect(response.statusCode).toBe(409);
    expect(response.json<ErrorJson>().error.code).toBe('QUOTE_EXPIRED');
  });

  it('keeps terminal states final', async () => {
    const created = await draft();
    await transition(created.id, { to: 'cancelled' });
    const response = await transition(created.id, { to: 'quoted', quoteId: await sendQuoteId() });
    expect(response.statusCode).toBe(409);
    expect(response.json<ErrorJson>().error.code).toBe('INVALID_TRANSITION');
  });

  it("returns 404 for another caller's transaction", async () => {
    const created = await draft();
    const response = await transition(created.id, { to: 'cancelled' }, asBob);
    expect(response.statusCode).toBe(404);
  });

  it('reports a conflict when the record changed underneath the request', async () => {
    const created = await draft();
    const [a, b] = await Promise.all([
      transition(created.id, { to: 'cancelled' }),
      transition(created.id, { to: 'cancelled' }),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([200, 409]);
  });
});

describe('GET /v1/activity', () => {
  it("lists the caller's state changes newest first, with paging", async () => {
    const created = await draft();
    clock.advance(1_000);
    await transition(created.id, { to: 'cancelled' });
    await draft({}, asBob);

    const response = await app.inject({ method: 'GET', url: '/v1/activity', headers: asAlice });
    const body = listActivityResponseSchema.parse(response.json());
    expect(body.mock).toBe(true);
    expect(body.items.map((item) => [item.transactionId, item.state, item.occurredAt])).toEqual([
      [created.id, 'cancelled', '2026-12-08T10:00:01.000Z'],
      [created.id, 'draft', '2026-12-08T10:00:00.000Z'],
    ]);

    const page1 = await app.inject({
      method: 'GET',
      url: '/v1/activity?limit=1',
      headers: asAlice,
    });
    const page1Body = listActivityResponseSchema.parse(page1.json());
    expect(page1Body.nextCursor).toBe(`${created.id}.1`);
    const page2 = await app.inject({
      method: 'GET',
      url: `/v1/activity?limit=1&cursor=${page1Body.nextCursor ?? ''}`,
      headers: asAlice,
    });
    expect(listActivityResponseSchema.parse(page2.json()).items[0]?.state).toBe('draft');
  });

  it('is empty for a new caller and rejects an unknown cursor', async () => {
    const empty = await app.inject({ method: 'GET', url: '/v1/activity', headers: asBob });
    expect(empty.json()).toEqual({ items: [], nextCursor: null, mock: true });

    const bad = await app.inject({
      method: 'GET',
      url: '/v1/activity?cursor=nope',
      headers: asBob,
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<ErrorJson>().error.code).toBe('INVALID_CURSOR');
  });
});
