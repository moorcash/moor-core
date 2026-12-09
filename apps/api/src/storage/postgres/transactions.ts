import { transactionSchema } from '@moor/shared';
import type { Transaction } from '@moor/shared';
import type { Kysely, Selectable, Transaction as DbTransaction } from 'kysely';

import type { Page } from '../../pagination';
import type {
  TransactionFilter,
  TransactionRepository,
} from '../../modules/transactions/repository';
import { ensureAccount } from './accounts';
import type { Database } from './database';

type TransactionRow = Selectable<Database['transactions']>;
type ChangeRow = Pick<
  Selectable<Database['transaction_state_changes']>,
  'transaction_id' | 'state' | 'at'
>;

/**
 * Transaction records and their state history. A record and the history entry that explains its current state are
 * always written in one database transaction.
 */
export class PostgresTransactionRepository implements TransactionRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async create(owner: string, transaction: Transaction): Promise<void> {
    if (transaction.history.length !== 1) {
      throw new Error('A new transaction has exactly one history entry');
    }
    await this.db.transaction().execute(async (trx) => {
      await ensureAccount(trx, owner);
      await trx
        .insertInto('transactions')
        .values({
          id: transaction.id,
          owner,
          kind: transaction.kind,
          state: transaction.state,
          chain_id: transaction.chainId,
          asset_id: transaction.assetId,
          to_asset_id: transaction.toAssetId,
          amount: transaction.amount,
          quote_id: transaction.quoteId,
          revision: transaction.history.length,
          mock: transaction.mock,
          created_at: transaction.createdAt,
          updated_at: transaction.updatedAt,
        })
        .execute();
      await insertLatestChange(trx, owner, transaction);
    });
  }

  async get(owner: string, id: string): Promise<Transaction | null> {
    const row = await this.db
      .selectFrom('transactions')
      .selectAll()
      .where('id', '=', id)
      .where('owner', '=', owner)
      .executeTakeFirst();
    if (!row) return null;
    const [transaction] = await this.#withHistory([row]);
    return transaction ?? null;
  }

  async list(
    owner: string,
    { kind, state, limit, cursor }: TransactionFilter,
  ): Promise<Page<Transaction> | null> {
    let query = this.db.selectFrom('transactions').selectAll().where('owner', '=', owner);
    if (cursor !== undefined) {
      // The cursor must name a record of this owner that also matches the filter, as with the in-memory store.
      let anchor = this.db
        .selectFrom('transactions')
        .select('seq')
        .where('id', '=', cursor)
        .where('owner', '=', owner);
      if (kind !== undefined) anchor = anchor.where('kind', '=', kind);
      if (state !== undefined) anchor = anchor.where('state', '=', state);
      const found = await anchor.executeTakeFirst();
      if (!found) return null;
      query = query.where('seq', '<', found.seq);
    }
    if (kind !== undefined) query = query.where('kind', '=', kind);
    if (state !== undefined) query = query.where('state', '=', state);

    const rows = await query
      .orderBy('seq', 'desc')
      .limit(limit + 1)
      .execute();
    const items = await this.#withHistory(rows.slice(0, limit));
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? last.id : null };
  }

  async replace(owner: string, expected: Transaction, next: Transaction): Promise<boolean> {
    if (next.history.length !== expected.history.length + 1) return false;
    return this.db.transaction().execute(async (trx) => {
      // The revision check makes a concurrent transition that read the same version update zero rows: Postgres
      // re-checks the WHERE clause after the first writer commits.
      const updated = await trx
        .updateTable('transactions')
        .set({
          state: next.state,
          quote_id: next.quoteId,
          revision: next.history.length,
          updated_at: next.updatedAt,
        })
        .where('id', '=', expected.id)
        .where('owner', '=', owner)
        .where('state', '=', expected.state)
        .where('revision', '=', expected.history.length)
        .where('updated_at', '=', new Date(expected.updatedAt))
        .executeTakeFirst();
      if (updated.numUpdatedRows === 0n) return false;
      await insertLatestChange(trx, owner, next);
      return true;
    });
  }

  async #withHistory(rows: TransactionRow[]): Promise<Transaction[]> {
    if (rows.length === 0) return [];
    const changes = await this.db
      .selectFrom('transaction_state_changes')
      .select(['transaction_id', 'state', 'at'])
      .where(
        'transaction_id',
        'in',
        rows.map((row) => row.id),
      )
      .orderBy('transaction_id')
      .orderBy('position')
      .execute();
    const history = new Map<string, ChangeRow[]>();
    for (const change of changes) {
      const entries = history.get(change.transaction_id) ?? [];
      entries.push(change);
      history.set(change.transaction_id, entries);
    }
    // History is read in a second statement, so a transition that commits in between can add an entry the row read
    // above does not know about yet. The row's revision is its history length: trim to it so state and history agree.
    return rows.map((row) =>
      toTransaction(row, (history.get(row.id) ?? []).slice(0, row.revision)),
    );
  }
}

function insertLatestChange(
  trx: DbTransaction<Database>,
  owner: string,
  transaction: Transaction,
): Promise<unknown> {
  const position = transaction.history.length - 1;
  const change = transaction.history[position];
  if (!change) throw new Error('A transaction always has at least one history entry');
  return trx
    .insertInto('transaction_state_changes')
    .values({ transaction_id: transaction.id, owner, position, state: change.state, at: change.at })
    .execute();
}

/** Parsed with the shared schema, so a row the API could not have written never reaches a client. */
function toTransaction(row: TransactionRow, changes: ChangeRow[]): Transaction {
  return transactionSchema.parse({
    id: row.id,
    kind: row.kind,
    state: row.state,
    chainId: row.chain_id,
    assetId: row.asset_id,
    amount: row.amount,
    toAssetId: row.to_asset_id,
    quoteId: row.quote_id,
    history: changes.map((change) => ({ state: change.state, at: change.at.toISOString() })),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    mock: row.mock,
  });
}
