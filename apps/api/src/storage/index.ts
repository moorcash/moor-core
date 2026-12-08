import { assertMockAllowed } from '@moor/shared';
import type { MockPolicy } from '@moor/shared';

import { InMemoryActivityRepository } from '../modules/activity/repository';
import type { ActivityRepository } from '../modules/activity/repository';
import { InMemoryAssetRepository } from '../modules/assets/repository';
import type { AssetRepository } from '../modules/assets/repository';
import { InMemoryQuoteRepository, MockGasEstimator } from '../modules/quotes/repository';
import type { GasEstimator, QuoteRepository } from '../modules/quotes/repository';
import { InMemoryRelayerDirectory } from '../modules/relayers/repository';
import type { RelayerDirectory } from '../modules/relayers/repository';
import { InMemoryTransactionRepository } from '../modules/transactions/repository';
import type { TransactionRepository } from '../modules/transactions/repository';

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
  return {
    assets: new InMemoryAssetRepository(),
    relayers: new InMemoryRelayerDirectory(),
    gas: new MockGasEstimator(),
    quotes: new InMemoryQuoteRepository(now),
    transactions: new InMemoryTransactionRepository(),
    activity: new InMemoryActivityRepository(),
    ping: () => Promise.resolve(true),
  };
}
