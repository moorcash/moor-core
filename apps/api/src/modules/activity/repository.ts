import type { ActivityItem } from '@moor/shared';

import { pageAfter } from '../../pagination';
import type { Page, PageRequest } from '../../pagination';

/**
 * Per-caller log of transaction state changes. In the target design a user's history is built on the user's own
 * device (ADR-0010, item 2), so a server-side log like this exists only for the Phase A mock flow and must not
 * become a store of private activity.
 */
export interface ActivityRepository {
  append(owner: string, item: ActivityItem): Promise<void>;
  /** Newest first. Returns null when the cursor names no item of this owner. */
  list(owner: string, page: PageRequest): Promise<Page<ActivityItem> | null>;
}

export class InMemoryActivityRepository implements ActivityRepository {
  readonly #items = new Map<string, ActivityItem[]>();

  append(owner: string, item: ActivityItem): Promise<void> {
    const items = this.#items.get(owner) ?? [];
    items.unshift(item);
    this.#items.set(owner, items);
    return Promise.resolve();
  }

  list(owner: string, page: PageRequest): Promise<Page<ActivityItem> | null> {
    return Promise.resolve(pageAfter(this.#items.get(owner) ?? [], page));
  }
}
