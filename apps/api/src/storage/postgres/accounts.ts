import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';

import type { Database } from './database';

/**
 * Advisory lock that orders account cleanup against writes. Every write that adds a row under an account holds it
 * shared; the cleanup that deletes unused wallet accounts holds it exclusively. Without it the cleanup could read an
 * account as unused while a sign-in or a new transaction is adding a row to it, and the ON DELETE CASCADE would then
 * remove that new row.
 */
const ACCOUNT_CLEANUP_LOCK = 0x6d6f6f72_0001;

/** Makes sure the account row exists, inside the caller's database transaction. */
export async function ensureAccount(trx: Transaction<Database>, subject: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock_shared(${ACCOUNT_CLEANUP_LOCK}::bigint)`.execute(trx);
  await trx
    .insertInto('accounts')
    .values({ subject })
    .onConflict((conflict) => conflict.column('subject').doNothing())
    .execute();
}

/**
 * Deletes wallet accounts that have no session and no transaction left, so the database does not keep a permanent
 * list of every address that ever signed in. Mock accounts are left alone: they hold seed data.
 */
export async function deleteUnusedWalletAccounts(db: Kysely<Database>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(${ACCOUNT_CLEANUP_LOCK}::bigint)`.execute(trx);
    await trx
      .deleteFrom('accounts')
      .where('subject', 'like', 'evm:%')
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('sessions')
              .select('sessions.id')
              .whereRef('sessions.subject', '=', 'accounts.subject'),
          ),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('transactions')
              .select('transactions.id')
              .whereRef('transactions.owner', '=', 'accounts.subject'),
          ),
        ),
      )
      .execute();
  });
}
