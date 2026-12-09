import { activityItemSchema } from '@moor/shared';
import type { ActivityItem } from '@moor/shared';
import type { Kysely } from 'kysely';

import type { ActivityRepository } from '../../modules/activity/repository';
import type { Page, PageRequest } from '../../pagination';
import type { Database } from './database';

/** The activity feed, read from the state history that transaction writes keep. Nothing writes here directly. */
export class PostgresActivityRepository implements ActivityRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async list(owner: string, { limit, cursor }: PageRequest): Promise<Page<ActivityItem> | null> {
    let query = this.db
      .selectFrom('transaction_state_changes as change')
      .innerJoin('transactions as tx', (join) =>
        join.onRef('tx.id', '=', 'change.transaction_id').onRef('tx.owner', '=', 'change.owner'),
      )
      .select([
        'change.event_seq',
        'change.transaction_id',
        'change.position',
        'change.state',
        'change.at',
        'tx.kind',
        'tx.chain_id',
        'tx.asset_id',
        'tx.amount',
        'tx.mock',
      ])
      .where('change.owner', '=', owner);
    if (cursor !== undefined) {
      const anchor = parseItemId(cursor);
      if (!anchor) return null;
      const found = await this.db
        .selectFrom('transaction_state_changes')
        .select('event_seq')
        .where('owner', '=', owner)
        .where('transaction_id', '=', anchor.transactionId)
        .where('position', '=', anchor.position)
        .executeTakeFirst();
      if (!found) return null;
      query = query.where('change.event_seq', '<', found.event_seq);
    }

    const rows = await query
      .orderBy('change.event_seq', 'desc')
      .limit(limit + 1)
      .execute();
    const items = rows.slice(0, limit).map((row) =>
      activityItemSchema.parse({
        id: `${row.transaction_id}.${String(row.position)}`,
        transactionId: row.transaction_id,
        kind: row.kind,
        state: row.state,
        chainId: row.chain_id,
        assetId: row.asset_id,
        amount: row.amount,
        occurredAt: row.at.toISOString(),
        mock: row.mock,
      }),
    );
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? last.id : null };
  }
}

/** Item ids are "<transaction id>.<history position>"; transaction ids never contain a dot. */
function parseItemId(id: string): { transactionId: string; position: number } | null {
  const match = /^([A-Za-z0-9_-]{1,64})\.(0|[1-9]\d{0,8})$/.exec(id);
  if (!match?.[1] || !match[2]) return null;
  return { transactionId: match[1], position: Number(match[2]) };
}
