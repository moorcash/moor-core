import { sql } from 'kysely';
import { NO_MIGRATIONS } from 'kysely/migration';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  PendingMigrationsError,
  assertMigrated,
  createMigrator,
  createPostgresRepositories,
  pendingMigrations,
} from '../../src/index';
import { createTestDatabase } from './database';
import type { TestDatabase } from './database';

const APP_TABLES = [
  'accounts',
  'auth_challenges',
  'quotes',
  'sessions',
  'transaction_state_changes',
  'transactions',
];
const ALL = ['0001_initial', '0002_auth'];

// Postgres SQLSTATE codes, so each refusal test proves which rule fired.
const CHECK_VIOLATION = '23514';
const FOREIGN_KEY_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';

async function tables(database: TestDatabase): Promise<string[]> {
  const { rows } = await sql<{ name: string }>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name NOT LIKE 'kysely_%' ORDER BY table_name
  `.execute(database.db);
  return rows.map((row) => row.name);
}

describe('migrations', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase({ migrate: false });
  });
  afterAll(async () => {
    await database.drop();
  });
  // Every test starts from an empty schema, so each one also runs on its own.
  beforeEach(async () => {
    assertMigrated(await createMigrator(database.db).migrateTo(NO_MIGRATIONS));
  });

  it('start from an empty database with everything pending', async () => {
    await expect(tables(database)).resolves.toEqual([]);
    await expect(pendingMigrations(database.db)).resolves.toEqual(ALL);
  });

  it('refuse to serve a database with pending migrations', async () => {
    await expect(
      createPostgresRepositories({ policy: { target: 'preview' }, connectionString: database.url }),
    ).rejects.toBeInstanceOf(PendingMigrationsError);
  });

  it('apply up to the latest and are a no-op when run again', async () => {
    const migrator = createMigrator(database.db);
    expect(assertMigrated(await migrator.migrateToLatest())).toEqual(
      ALL.map((name) => `up ${name}`),
    );
    expect(assertMigrated(await migrator.migrateToLatest())).toEqual([]);
    await expect(pendingMigrations(database.db)).resolves.toEqual([]);
    await expect(tables(database)).resolves.toEqual(APP_TABLES);
  });

  it('roll all the way down and back up', async () => {
    const migrator = createMigrator(database.db);
    assertMigrated(await migrator.migrateToLatest());
    expect(assertMigrated(await migrator.migrateTo(NO_MIGRATIONS))).toEqual(
      ALL.toReversed().map((name) => `down ${name}`),
    );
    await expect(tables(database)).resolves.toEqual([]);
    expect(assertMigrated(await migrator.migrateUp())).toEqual(['up 0001_initial']);
    expect(assertMigrated(await migrator.migrateUp())).toEqual(['up 0002_auth']);
    await expect(tables(database)).resolves.toEqual(APP_TABLES);
  });

  it('let two migrators race without applying anything twice', async () => {
    const results = await Promise.all([
      createMigrator(database.db).migrateToLatest(),
      createMigrator(database.db).migrateToLatest(),
    ]);
    expect(results.flatMap((result) => assertMigrated(result))).toEqual(
      ALL.map((name) => `up ${name}`),
    );
  });
});

describe('schema constraints', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase();
    await sql`INSERT INTO accounts (subject) VALUES ('alice')`.execute(database.db);
  });
  afterAll(async () => {
    await database.drop();
  });

  const insertTransaction = (overrides: Record<string, unknown>) => {
    const row = {
      id: `tx-${Math.random().toString(36).slice(2, 10)}`,
      owner: 'alice',
      kind: 'send',
      state: 'draft',
      chain_id: 'eip155:31337',
      asset_id: 'eip155:31337/native',
      to_asset_id: null,
      amount: '1',
      revision: 1,
      mock: true,
      created_at: '2026-12-08T10:00:00.000Z',
      updated_at: '2026-12-08T10:00:00.000Z',
      ...overrides,
    };
    return database.db.insertInto('transactions').values(row).execute();
  };

  it('accept a well-formed record', async () => {
    await expect(insertTransaction({ id: 'tx-ok' })).resolves.toBeDefined();
  });

  it.each([
    ['a zero amount', { amount: '0' }, CHECK_VIOLATION],
    ['a negative amount', { amount: '-1' }, CHECK_VIOLATION],
    ['an amount above uint256', { amount: (2n ** 256n).toString() }, CHECK_VIOLATION],
    ['a malformed chain id', { chain_id: 'eip155:0' }, CHECK_VIOLATION],
    [
      'an uppercase asset address',
      { asset_id: 'eip155:31337/erc20:0xABCDEF0000000000000000000000000000000000' },
      CHECK_VIOLATION,
    ],
    ['an unknown state', { state: 'executed' }, CHECK_VIOLATION],
    ['a swap without a target asset', { kind: 'swap' }, CHECK_VIOLATION],
    ['a target asset on a non-swap', { to_asset_id: 'eip155:31337/native' }, CHECK_VIOLATION],
    ['an owner with no account', { owner: 'mallory' }, FOREIGN_KEY_VIOLATION],
    ['an id outside the shared format', { id: 'tx 1' }, CHECK_VIOLATION],
  ])('refuse %s', async (_label, overrides, code) => {
    await expect(insertTransaction(overrides)).rejects.toMatchObject({ code });
  });

  it('refuse history for a missing transaction or a repeated position', async () => {
    const change = (position: number, transactionId = 'tx-ok') =>
      sql`INSERT INTO transaction_state_changes (transaction_id, owner, position, state, at)
          VALUES (${transactionId}, 'alice', ${position}, 'draft', now())`.execute(database.db);
    await expect(change(0, 'tx-missing')).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
    await expect(change(0)).resolves.toBeDefined();
    await expect(change(0)).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
  });

  it('delete a transaction with its history when its account is deleted', async () => {
    await sql`DELETE FROM accounts WHERE subject = 'alice'`.execute(database.db);
    const { rows } = await sql<{ count: string }>`
      SELECT (SELECT count(*) FROM transactions) + (SELECT count(*) FROM transaction_state_changes) AS count
    `.execute(database.db);
    expect(rows[0]?.count).toBe('0');
  });
});
