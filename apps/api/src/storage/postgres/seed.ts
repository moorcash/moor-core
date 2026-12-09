import type { LifecycleState, Transaction } from '@moor/shared';
import type { Kysely } from 'kysely';

import { MOCK_ASSETS } from '../../modules/assets/repository';
import type { Database } from './database';
import { PostgresTransactionRepository } from './transactions';

interface SeedTransaction {
  owner: string;
  id: string;
  kind: Transaction['kind'];
  amount: string;
  /** States after the first, applied in order through the repository's compare-and-set. */
  path: LifecycleState[];
  swapTo?: boolean;
}

// Owners match the MockSession subjects used in development ("Authorization: MockSession alice").
const SEED: SeedTransaction[] = [
  {
    owner: 'alice',
    id: 'seed-alice-deposit',
    kind: 'deposit',
    amount: '1000000000000000000',
    path: ['cancelled'],
  },
  { owner: 'alice', id: 'seed-alice-send', kind: 'send', amount: '25000000', path: [] },
  {
    owner: 'bob',
    id: 'seed-bob-swap',
    kind: 'swap',
    amount: '500000000000000000',
    path: [],
    swapTo: true,
  },
];

const START = Date.parse('2026-01-01T00:00:00.000Z');

/**
 * MOCK_NOT_PRIVATE development data: a few mock transactions for the development subjects. Idempotent: records that
 * already exist are left alone. The asset allowlist and relayer directory are not seeded; they live in code.
 */
export async function seedDevelopmentData(db: Kysely<Database>): Promise<string[]> {
  const repository = new PostgresTransactionRepository(db);
  const [native, token] = MOCK_ASSETS;
  if (!native || !token) throw new Error('The mock asset list changed; update the seed');

  const created: string[] = [];
  for (const [index, seed] of SEED.entries()) {
    if (await repository.get(seed.owner, seed.id)) continue;
    let at = START + index * 60_000;
    const stamp = (): string => new Date((at += 1_000)).toISOString();
    const first = stamp();
    let transaction: Transaction = {
      id: seed.id,
      kind: seed.kind,
      state: 'draft',
      chainId: native.chainId,
      assetId: native.id,
      amount: seed.amount,
      toAssetId: seed.swapTo ? token.id : null,
      quoteId: null,
      history: [{ state: 'draft', at: first }],
      createdAt: first,
      updatedAt: first,
      mock: true,
    };
    await repository.create(seed.owner, transaction);
    for (const state of seed.path) {
      const changedAt = stamp();
      const next: Transaction = {
        ...transaction,
        state,
        history: [...transaction.history, { state, at: changedAt }],
        updatedAt: changedAt,
      };
      if (!(await repository.replace(seed.owner, transaction, next))) {
        throw new Error(`Seeding ${seed.id} raced with another writer`);
      }
      transaction = next;
    }
    created.push(seed.id);
  }
  return created;
}
