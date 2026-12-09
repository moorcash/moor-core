import { assertMockAllowed } from '@moor/shared';
import type { MockPolicy } from '@moor/shared';
import { sql } from 'kysely';

import { InMemoryAssetRepository } from '../../modules/assets/repository';
import { MockGasEstimator } from '../../modules/quotes/repository';
import { InMemoryRelayerDirectory } from '../../modules/relayers/repository';
import type { Repositories } from '../index';
import { PostgresActivityRepository } from './activity';
import { PostgresAuthStore } from './auth';
import { connectDatabase } from './database';
import type { DatabaseOptions } from './database';
import { pendingMigrations } from './migrate';
import { PostgresQuoteRepository } from './quotes';
import { PostgresTransactionRepository } from './transactions';

export { connectDatabase } from './database';
export type { Database, DatabaseHandle, DatabaseOptions } from './database';
export { isDatabaseUnavailable } from './errors';
export { assertMigrated, createMigrator, pendingMigrations } from './migrate';

/** A readiness probe must answer quickly even when connecting would hang until the connect timeout. */
const PING_TIMEOUT_MS = 2_000;

export interface PostgresRepositoriesOptions extends DatabaseOptions {
  policy: MockPolicy;
  now?: () => Date;
}

export class PendingMigrationsError extends Error {
  constructor(readonly pending: string[]) {
    super(`The database has unapplied migrations: ${pending.join(', ')}. Run "pnpm db:migrate".`);
    this.name = 'PendingMigrationsError';
  }
}

/**
 * MOCK_NOT_PRIVATE: Postgres storage for quotes, transactions, activity and wallet sign-in sessions. The records it holds are Phase A mock
 * data, and whether the server should keep per-user transaction history at all is still open (ADR-0010, item 2),
 * so a production build refuses it unless mocks are explicitly allowed. The asset allowlist, relayer directory
 * and gas figures stay reviewed configuration in code: nothing writes them at runtime.
 *
 * Refuses to start against a database with unapplied migrations; the API never changes the schema itself.
 */
export async function createPostgresRepositories({
  policy,
  now = () => new Date(),
  ...database
}: PostgresRepositoriesOptions): Promise<Repositories> {
  assertMockAllowed(policy, 'Postgres storage of mock transactions and activity');
  const { db, close } = connectDatabase(database);
  try {
    const pending = await pendingMigrations(db);
    if (pending.length > 0) throw new PendingMigrationsError(pending);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    assets: new InMemoryAssetRepository(),
    relayers: new InMemoryRelayerDirectory(),
    gas: new MockGasEstimator(),
    quotes: new PostgresQuoteRepository(db, now),
    transactions: new PostgresTransactionRepository(db),
    activity: new PostgresActivityRepository(db),
    auth: new PostgresAuthStore(db),
    ping: () => withTimeout(sql`SELECT 1`.execute(db), PING_TIMEOUT_MS).then(() => true),
    close,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Database did not answer within ${String(ms)} ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}
