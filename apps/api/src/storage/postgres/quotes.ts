import { feeQuoteSchema } from '@moor/shared';
import type { FeeQuote } from '@moor/shared';
import type { Kysely } from 'kysely';

import type { QuoteRepository } from '../../modules/quotes/repository';
import type { Database } from './database';

export class PostgresQuoteRepository implements QuoteRepository {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly now: () => Date,
  ) {}

  async save(quote: FeeQuote): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('quotes').where('expires_at', '<=', this.now()).execute();
      await trx
        .insertInto('quotes')
        .values({
          id: quote.id,
          kind: quote.kind,
          chain_id: quote.chainId,
          asset_id: quote.assetId,
          to_asset_id: quote.toAssetId,
          amount: quote.amount,
          body: JSON.stringify(quote),
          mock: quote.mock,
          expires_at: quote.expiresAt,
        })
        .execute();
    });
  }

  async get(id: string): Promise<FeeQuote | null> {
    const row = await this.db
      .selectFrom('quotes')
      .select('body')
      .where('id', '=', id)
      .executeTakeFirst();
    // Re-validated so a row changed outside the API can never reach a client as a quote.
    return row ? feeQuoteSchema.parse(row.body) : null;
  }
}
