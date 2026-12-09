import { assertMockAllowed } from '@moor/shared';
import type { MockPolicy } from '@moor/shared';

import { InMemoryActivityRepository } from '../modules/activity/repository';
import type { ActivityRepository } from '../modules/activity/repository';
import { InMemoryAssetRepository } from '../modules/assets/repository';
import { InMemoryAuthStore } from '../modules/auth/store';
import type { AuthStore } from '../modules/auth/store';
import type { AssetRepository } from '../modules/assets/repository';
import { InMemoryQuoteRepository, MockGasEstimator } from '../modules/quotes/repository';
import type { GasEstimator, QuoteRepository } from '../modules/quotes/repository';
import { InMemoryRelayerDirectory } from '../modules/relayers/repository';
import type { RelayerDirectory } from '../modules/relayers/repository';
import { InMemoryTransactionRepository } from '../modules/transactions/repository';
import type { TransactionRepository } from '../modules/transactions/repository';
import type { ApiConfig } from '../config';
import { createPostgresRepositories } from './postgres';

/**
 * Every data source the API reads or writes. No repository may store private keys, viewing keys or
 * detection-capable secrets (ADR-0010).
 */
export interface Repositories {
  assets: AssetRepository;
  relayers: RelayerDirectory;
  gas: GasEstimator;
  quotes: QuoteRepository;
  transactions: TransactionRepository;
  activity: ActivityRepository;
  /** Sign-in challenges and sessions. */
  auth: AuthStore;
  /** Readiness probe for the backing store. */
  ping(): Promise<boolean>;
  close?(): Promise<void>;
}

/**
 * MOCK_NOT_PRIVATE: in-memory storage with mock chain data that forgets everything on restart. Refuses to load in
 * a production build unless mocks are explicitly allowed.
 */
export function createInMemoryRepositories(
  policy: MockPolicy,
  now: () => Date = () => new Date(),
): Repositories {
  assertMockAllowed(policy, 'In-memory repositories');
  const transactions = new InMemoryTransactionRepository();
  return {
    assets: new InMemoryAssetRepository(),
    relayers: new InMemoryRelayerDirectory(),
    gas: new MockGasEstimator(),
    quotes: new InMemoryQuoteRepository(now),
    transactions,
    activity: new InMemoryActivityRepository(transactions.feedOf),
    auth: new InMemoryAuthStore(),
    ping: () => Promise.resolve(true),
  };
}

/** The storage selected by STORAGE_DRIVER. */
export function createRepositories(
  config: ApiConfig,
  policy: MockPolicy,
  now: () => Date,
  onConnectionError: (error: Error) => void,
): Promise<Repositories> {
  if (config.STORAGE_DRIVER === 'memory') {
    return Promise.resolve(createInMemoryRepositories(policy, now));
  }
  if (config.DATABASE_URL === undefined) {
    return Promise.reject(new Error('DATABASE_URL is required for the postgres storage driver'));
  }
  return createPostgresRepositories({
    policy,
    now,
    connectionString: config.DATABASE_URL,
    maxConnections: config.DB_POOL_MAX,
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    connectTimeoutMs: config.DB_CONNECT_TIMEOUT_MS,
    onConnectionError,
  });
}
