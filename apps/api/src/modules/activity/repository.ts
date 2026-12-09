import type { ActivityItem, Transaction } from '@moor/shared';

import { pageAfter } from '../../pagination';
import type { Page, PageRequest } from '../../pagination';

/**
 * Per-caller feed of transaction state changes, read-only: each change is written together with the transaction
 * it belongs to (see TransactionRepository), so the feed can never disagree with the record. In the target design
 * a user's history is built on the user's own device (ADR-0010, item 2), so a server-side feed like this exists
 * only for the Phase A mock flow and must not become a store of private activity.
 */
export interface ActivityRepository {
  /** Newest first. Returns null when the cursor names no item of this owner. */
  list(owner: string, page: PageRequest): Promise<Page<ActivityItem> | null>;
}

/**
 * The feed item for one history entry. A state can repeat (quoted -> quoted), so the item id uses the entry's
 * position rather than its state.
 */
export function activityItemAt(transaction: Transaction, position: number): ActivityItem {
  const change = transaction.history[position];
  if (!change) {
    throw new Error(`Transaction has no history entry at position ${String(position)}`);
  }
  return {
    id: `${transaction.id}.${String(position)}`,
    transactionId: transaction.id,
    kind: transaction.kind,
    state: change.state,
    chainId: transaction.chainId,
    assetId: transaction.assetId,
    amount: transaction.amount,
    occurredAt: change.at,
    mock: true,
  };
}

/** Reads the feed that the in-memory transaction store keeps next to its records. */
export class InMemoryActivityRepository implements ActivityRepository {
  constructor(private readonly feedOf: (owner: string) => readonly ActivityItem[]) {}

  list(owner: string, page: PageRequest): Promise<Page<ActivityItem> | null> {
    return Promise.resolve(pageAfter(this.feedOf(owner), page));
  }
}
