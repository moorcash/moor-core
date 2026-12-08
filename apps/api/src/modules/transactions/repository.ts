import type { LifecycleState, Transaction, TransactionKind } from '@moor/shared';

import { pageAfter } from '../../pagination';
import type { Page, PageRequest } from '../../pagination';

export interface TransactionFilter extends PageRequest {
  kind?: TransactionKind | undefined;
  state?: LifecycleState | undefined;
}

/**
 * Transaction records, always scoped to the caller that created them: a lookup with another owner behaves as if the
 * record did not exist. Records hold public lifecycle data only, never recipients, keys, notes or proofs
 * (ADR-0010).
 */
export interface TransactionRepository {
  create(owner: string, transaction: Transaction): Promise<void>;
  get(owner: string, id: string): Promise<Transaction | null>;
  /** Newest first. Returns null when the cursor names no matching record of this owner. */
  list(owner: string, filter: TransactionFilter): Promise<Page<Transaction> | null>;
  /**
   * Compare-and-set: replaces the record only if its stored state and `updatedAt` still equal those of
   * `expected`. Returns false when it is missing or another request changed it first.
   */
  replace(owner: string, expected: Transaction, next: Transaction): Promise<boolean>;
}

interface StoredTransaction {
  owner: string;
  transaction: Transaction;
}

export class InMemoryTransactionRepository implements TransactionRepository {
  readonly #records = new Map<string, StoredTransaction>();

  create(owner: string, transaction: Transaction): Promise<void> {
    if (this.#records.has(transaction.id)) {
      return Promise.reject(new Error('Transaction id collision'));
    }
    this.#records.set(transaction.id, { owner, transaction });
    return Promise.resolve();
  }

  get(owner: string, id: string): Promise<Transaction | null> {
    const record = this.#records.get(id);
    return Promise.resolve(record?.owner === owner ? record.transaction : null);
  }

  list(
    owner: string,
    { kind, state, ...page }: TransactionFilter,
  ): Promise<Page<Transaction> | null> {
    const matching = [...this.#records.values()]
      .filter((record) => record.owner === owner)
      .map((record) => record.transaction)
      .filter(
        (tx) =>
          (kind === undefined || tx.kind === kind) && (state === undefined || tx.state === state),
      )
      .reverse();
    return Promise.resolve(pageAfter(matching, page));
  }

  replace(owner: string, expected: Transaction, next: Transaction): Promise<boolean> {
    const record = this.#records.get(expected.id);
    const current = record?.transaction;
    if (
      record?.owner !== owner ||
      current?.state !== expected.state ||
      current.updatedAt !== expected.updatedAt ||
      current.history.length !== expected.history.length
    ) {
      return Promise.resolve(false);
    }
    record.transaction = next;
    return Promise.resolve(true);
  }
}
