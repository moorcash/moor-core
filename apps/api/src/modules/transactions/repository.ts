import type { ActivityItem, LifecycleState, Transaction, TransactionKind } from '@moor/shared';

import { pageAfter } from '../../pagination';
import type { Page, PageRequest } from '../../pagination';
import { activityItemAt } from '../activity/repository';

export interface TransactionFilter extends PageRequest {
  kind?: TransactionKind | undefined;
  state?: LifecycleState | undefined;
}

/**
 * Transaction records, always scoped to the caller that created them: a lookup with another owner behaves as if the
 * record did not exist. Records hold public lifecycle data only, never recipients, keys, notes or proofs
 * (ADR-0010).
 *
 * Each write also records the newest history entry as an activity item, atomically with the record itself, so the
 * activity feed never shows a change the record lacks or the reverse.
 */
export interface TransactionRepository {
  /** Stores a new record whose history holds exactly its first entry. */
  create(owner: string, transaction: Transaction): Promise<void>;
  get(owner: string, id: string): Promise<Transaction | null>;
  /** Newest first. Returns null when the cursor names no matching record of this owner. */
  list(owner: string, filter: TransactionFilter): Promise<Page<Transaction> | null>;
  /**
   * Compare-and-set: replaces the record only if its stored state, `updatedAt` and history length still equal
   * those of `expected`, and `next` adds exactly one history entry. Returns false when it is missing or another
   * request changed it first.
   */
  replace(owner: string, expected: Transaction, next: Transaction): Promise<boolean>;
}

interface StoredTransaction {
  owner: string;
  transaction: Transaction;
}

export class InMemoryTransactionRepository implements TransactionRepository {
  readonly #records = new Map<string, StoredTransaction>();
  /** Activity items per owner, newest first. */
  readonly #feeds = new Map<string, ActivityItem[]>();

  create(owner: string, transaction: Transaction): Promise<void> {
    if (transaction.history.length !== 1) {
      return Promise.reject(new Error('A new transaction has exactly one history entry'));
    }
    if (this.#records.has(transaction.id)) {
      return Promise.reject(new Error('Transaction id collision'));
    }
    this.#records.set(transaction.id, { owner, transaction });
    this.#recordLatestChange(owner, transaction);
    return Promise.resolve();
  }

  /** The activity feed derived from this store, for InMemoryActivityRepository. */
  readonly feedOf = (owner: string): readonly ActivityItem[] => this.#feeds.get(owner) ?? [];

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
      current.history.length !== expected.history.length ||
      next.history.length !== expected.history.length + 1
    ) {
      return Promise.resolve(false);
    }
    record.transaction = next;
    this.#recordLatestChange(owner, next);
    return Promise.resolve(true);
  }

  #recordLatestChange(owner: string, transaction: Transaction): void {
    const feed = this.#feeds.get(owner) ?? [];
    feed.unshift(activityItemAt(transaction, transaction.history.length - 1));
    this.#feeds.set(owner, feed);
  }
}
