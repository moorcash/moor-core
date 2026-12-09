import { randomUUID } from 'node:crypto';

import type { FeeQuote, Transaction } from '@moor/shared';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createInMemoryRepositories, createPostgresRepositories } from '../../src/index';
import type { Repositories } from '../../src/index';
import { ANVIL, ETH, MUSD, buildTestApp } from '../helpers';
import { createTestDatabase } from './database';
import type { TestDatabase } from './database';

const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1_000).toISOString();

function draft(id: string, seconds = 0, overrides: Partial<Transaction> = {}): Transaction {
  return {
    id,
    kind: 'send',
    state: 'draft',
    chainId: ANVIL,
    assetId: ETH,
    amount: '1000',
    toAssetId: null,
    quoteId: null,
    history: [{ state: 'draft', at: at(seconds) }],
    createdAt: at(seconds),
    updatedAt: at(seconds),
    mock: true,
    ...overrides,
  };
}

function advance(tx: Transaction, state: Transaction['state'], seconds: number): Transaction {
  return {
    ...tx,
    state,
    history: [...tx.history, { state, at: at(seconds) }],
    updatedAt: at(seconds),
  };
}

interface Store {
  repositories: Repositories;
  dispose(): Promise<void>;
}

const stores: [string, () => Promise<Store>][] = [
  [
    'in-memory',
    () =>
      Promise.resolve({
        repositories: createInMemoryRepositories({ target: 'preview' }, () => new Date(T0)),
        dispose: () => Promise.resolve(),
      }),
  ],
  [
    'postgres',
    async () => {
      const database = await createTestDatabase();
      const repositories = await createPostgresRepositories({
        policy: { target: 'preview' },
        connectionString: database.url,
        now: () => new Date(T0),
      });
      return {
        repositories,
        dispose: async () => {
          await repositories.close?.();
          await database.drop();
        },
      };
    },
  ],
];

// The same contract holds for both stores, so the in-memory one stays a faithful stand-in in unit tests.
describe.each(stores)('%s repositories', (_name, open) => {
  let store: Store;
  let repos: Repositories;

  beforeAll(async () => {
    store = await open();
    repos = store.repositories;
  });
  afterAll(async () => {
    await store.dispose();
  });

  it('stores a transaction and reads it back exactly', async () => {
    const tx = draft('tx-roundtrip', 0, {
      kind: 'swap',
      toAssetId: MUSD,
      amount: '115792089237316195423570985008687907853269984665640564039457584007913129639935',
    });
    await repos.transactions.create('alice', tx);
    await expect(repos.transactions.get('alice', tx.id)).resolves.toEqual(tx);
  });

  it('hides records from other owners', async () => {
    await repos.transactions.create('alice', draft('tx-private'));
    await expect(repos.transactions.get('bob', 'tx-private')).resolves.toBeNull();
    const bobs = await repos.transactions.list('bob', { limit: 50 });
    expect(bobs?.items.map((tx) => tx.id)).not.toContain('tx-private');
    await expect(
      repos.transactions.list('bob', { limit: 5, cursor: 'tx-private' }),
    ).resolves.toBeNull();
    const before = await repos.transactions.get('alice', 'tx-private');
    if (!before) throw new Error('missing');
    await expect(
      repos.transactions.replace('bob', before, advance(before, 'cancelled', 1)),
    ).resolves.toBe(false);
  });

  it('pages newest first with a cursor that stays stable while records arrive', async () => {
    for (let i = 0; i < 5; i++)
      await repos.transactions.create('carol', draft(`tx-page-${String(i)}`, i));
    const first = await repos.transactions.list('carol', { limit: 2 });
    expect(first?.items.map((tx) => tx.id)).toEqual(['tx-page-4', 'tx-page-3']);
    await repos.transactions.create('carol', draft('tx-page-new', 10));
    const second = await repos.transactions.list('carol', {
      limit: 2,
      cursor: first?.nextCursor ?? undefined,
    });
    expect(second?.items.map((tx) => tx.id)).toEqual(['tx-page-2', 'tx-page-1']);
    const third = await repos.transactions.list('carol', {
      limit: 2,
      cursor: second?.nextCursor ?? undefined,
    });
    expect(third).toEqual({
      items: [expect.objectContaining({ id: 'tx-page-0' })],
      nextCursor: null,
    });
    await expect(
      repos.transactions.list('carol', { limit: 2, cursor: 'nope' }),
    ).resolves.toBeNull();
  });

  it('filters by kind and state', async () => {
    await repos.transactions.create('dave', draft('tx-f-send'));
    await repos.transactions.create('dave', draft('tx-f-deposit', 1, { kind: 'deposit' }));
    const deposits = await repos.transactions.list('dave', { limit: 10, kind: 'deposit' });
    expect(deposits?.items.map((tx) => tx.id)).toEqual(['tx-f-deposit']);
    const quoted = await repos.transactions.list('dave', { limit: 10, state: 'quoted' });
    expect(quoted?.items).toEqual([]);
    // A cursor outside the filter is not a valid position in that listing.
    await expect(
      repos.transactions.list('dave', { limit: 10, kind: 'deposit', cursor: 'tx-f-send' }),
    ).resolves.toBeNull();
  });

  it('applies a transition and records it in history and activity together', async () => {
    const tx = draft('tx-move');
    await repos.transactions.create('erin', tx);
    const next = advance(tx, 'cancelled', 5);
    await expect(repos.transactions.replace('erin', tx, next)).resolves.toBe(true);
    await expect(repos.transactions.get('erin', tx.id)).resolves.toEqual(next);
    const feed = await repos.activity.list('erin', { limit: 10 });
    expect(feed?.items.map((item) => [item.id, item.state, item.occurredAt])).toEqual([
      ['tx-move.1', 'cancelled', at(5)],
      ['tx-move.0', 'draft', at(0)],
    ]);
    // A stale writer that read the old version loses.
    await expect(repos.transactions.replace('erin', tx, advance(tx, 'quoted', 6))).resolves.toBe(
      false,
    );
  });

  it('lets exactly one of many concurrent transitions of one version win', async () => {
    const tx = draft('tx-race');
    await repos.transactions.create('frank', tx);
    const attempts = Array.from({ length: 8 }, (_, i) =>
      repos.transactions.replace('frank', tx, advance(tx, i % 2 ? 'cancelled' : 'quoted', i + 1)),
    );
    const results = await Promise.all(attempts);
    expect(results.filter(Boolean)).toHaveLength(1);
    const stored = await repos.transactions.get('frank', tx.id);
    expect(stored?.history).toHaveLength(2);
    const feed = await repos.activity.list('frank', { limit: 10 });
    expect(feed?.items).toHaveLength(2);
    expect(feed?.items[0]?.state).toBe(stored?.state);
  });

  it('pages activity by item id and rejects unknown or foreign cursors', async () => {
    let tx = draft('tx-feed');
    await repos.transactions.create('gina', tx);
    for (const [i, state] of (['quoted', 'quoted', 'cancelled'] as const).entries()) {
      const next = advance(tx, state, i + 1);
      await repos.transactions.replace('gina', tx, next);
      tx = next;
    }
    const first = await repos.activity.list('gina', { limit: 3 });
    expect(first?.items.map((item) => item.id)).toEqual(['tx-feed.3', 'tx-feed.2', 'tx-feed.1']);
    expect(first?.nextCursor).toBe('tx-feed.1');
    const rest = await repos.activity.list('gina', { limit: 3, cursor: 'tx-feed.1' });
    expect(rest).toEqual({
      items: [expect.objectContaining({ id: 'tx-feed.0' })],
      nextCursor: null,
    });
    await expect(
      repos.activity.list('gina', { limit: 3, cursor: 'tx-feed.9' }),
    ).resolves.toBeNull();
    await expect(repos.activity.list('bob', { limit: 3, cursor: 'tx-feed.1' })).resolves.toBeNull();
    await expect(repos.activity.list('gina', { limit: 3, cursor: 'garbage' })).resolves.toBeNull();
  });

  it('keeps an issued quote and finds nothing for an unknown id', async () => {
    const issued = await issueQuote(repos);
    await expect(repos.quotes.get(issued.id)).resolves.toEqual(issued);
    await expect(repos.quotes.get('no-such-quote')).resolves.toBeNull();
  });
});

/** A real quote, built by the app's quote service, saved through the repository under test. */
async function issueQuote(repos: Repositories): Promise<FeeQuote> {
  const app = await buildTestApp({
    repositories: repos,
    clock: { now: () => new Date(T0), newId: () => randomUUID() },
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/quotes/send',
      payload: { chainId: ANVIL, assetId: ETH, amount: '1000' },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ quote: FeeQuote }>().quote;
  } finally {
    await app.close();
  }
}

describe('postgres-only guarantees', () => {
  let database: TestDatabase;
  let repos: Repositories;

  beforeAll(async () => {
    database = await createTestDatabase();
    repos = await createPostgresRepositories({
      policy: { target: 'preview' },
      connectionString: database.url,
      now: () => new Date(T0),
    });
  });
  afterAll(async () => {
    await repos.close?.();
    await database.drop();
  });

  it('rolls back the state change when its history entry cannot be written', async () => {
    const tx = draft('tx-atomic');
    await repos.transactions.create('alice', tx);
    // Occupy history position 1 behind the repository's back, so the transition's insert fails.
    await sql`INSERT INTO transaction_state_changes (transaction_id, owner, position, state, at)
              VALUES ('tx-atomic', 'alice', 1, 'quoted', now())`.execute(database.db);
    await expect(
      repos.transactions.replace('alice', tx, advance(tx, 'cancelled', 1)),
    ).rejects.toThrow();
    const row = await database.db
      .selectFrom('transactions')
      .select(['state', 'revision'])
      .where('id', '=', 'tx-atomic')
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ state: 'draft', revision: 1 });
  });

  it('returns history that matches the state it read, even if a newer entry lands in between', async () => {
    const tx = draft('tx-snapshot');
    await repos.transactions.create('alice', tx);
    // A history entry the record does not count yet: what a concurrent transition looks like between two reads.
    await sql`INSERT INTO transaction_state_changes (transaction_id, owner, position, state, at)
              VALUES ('tx-snapshot', 'alice', 1, 'quoted', now())`.execute(database.db);
    const read = await repos.transactions.get('alice', 'tx-snapshot');
    expect(read?.state).toBe('draft');
    expect(read?.history.map((entry) => entry.state)).toEqual(['draft']);
  });

  it('refuses a new record whose history is not exactly its first entry', async () => {
    const tx = draft('tx-long');
    const longer = advance(tx, 'cancelled', 1);
    await expect(repos.transactions.create('alice', longer)).rejects.toThrow(/exactly one/);
    await expect(repos.transactions.get('alice', 'tx-long')).resolves.toBeNull();
  });

  it('rolls back a new record when its first history entry cannot be written', async () => {
    const broken = draft('tx-broken', 0, { history: [{ state: 'draft', at: 'not a time' }] });
    await expect(repos.transactions.create('alice', broken)).rejects.toThrow();
    await expect(repos.transactions.get('alice', 'tx-broken')).resolves.toBeNull();
  });

  it('prunes expired quotes when a new one is saved', async () => {
    const quote = await issueQuote(repos);
    await sql`UPDATE quotes SET expires_at = '2000-01-01T00:00:00Z'`.execute(database.db);
    await issueQuote(repos);
    await expect(repos.quotes.get(quote.id)).resolves.toBeNull();
  });

  it('refuses to return a quote row that no longer matches the shared schema', async () => {
    const quote = await issueQuote(repos);
    await sql`UPDATE quotes SET body = jsonb_set(body, '{amount}', '"-1"') WHERE id = ${quote.id}`.execute(
      database.db,
    );
    await expect(repos.quotes.get(quote.id)).rejects.toThrow();
  });

  it('stores amounts as exact integers, never through a float', async () => {
    const amount = '123456789012345678901234567890123456789';
    await repos.transactions.create('alice', draft('tx-big', 0, { amount }));
    const row = await database.db
      .selectFrom('transactions')
      .select('amount')
      .where('id', '=', 'tx-big')
      .executeTakeFirstOrThrow();
    expect(row.amount).toBe(amount);
  });
});
