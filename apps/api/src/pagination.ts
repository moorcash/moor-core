export interface PageRequest {
  limit: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string | undefined;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * Pages through items that are already sorted newest first. The cursor is the id of the last item served, so
 * pages stay stable while new items arrive at the front. Returns null when the cursor names no item.
 */
export function pageAfter<T extends { id: string }>(
  sorted: readonly T[],
  { limit, cursor }: PageRequest,
): Page<T> | null {
  let start = 0;
  if (cursor !== undefined) {
    const index = sorted.findIndex((item) => item.id === cursor);
    if (index === -1) return null;
    start = index + 1;
  }
  const items = sorted.slice(start, start + limit);
  const last = items.at(-1);
  const hasMore = start + limit < sorted.length;
  return { items, nextCursor: hasMore && last ? last.id : null };
}
