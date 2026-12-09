import type { Kysely, Selectable } from 'kysely';

import type { AuthStore, ChallengeRecord, SessionRecord } from '../../modules/auth/store';
import { deleteUnusedWalletAccounts, ensureAccount } from './accounts';
import type { Database } from './database';

const iso = (date: Date): string => date.toISOString();

function toChallenge(row: Selectable<Database['auth_challenges']>): ChallengeRecord {
  return {
    nonce: row.nonce,
    address: row.address,
    chainId: Number(row.chain_id),
    domain: row.domain,
    uri: row.uri,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
  };
}

function toSession(row: Selectable<Database['sessions']>): SessionRecord {
  return {
    id: row.id,
    tokenHash: row.token_hash,
    subject: row.subject,
    chainId: Number(row.chain_id),
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
  };
}

export class PostgresAuthStore implements AuthStore {
  constructor(private readonly db: Kysely<Database>) {}

  async saveChallenge(challenge: ChallengeRecord): Promise<void> {
    await this.db
      .insertInto('auth_challenges')
      .values({
        nonce: challenge.nonce,
        address: challenge.address,
        chain_id: challenge.chainId,
        domain: challenge.domain,
        uri: challenge.uri,
        issued_at: iso(challenge.issuedAt),
        expires_at: iso(challenge.expiresAt),
      })
      .execute();
  }

  async consumeChallenge(nonce: string, now: Date): Promise<ChallengeRecord | null> {
    const row = await this.db
      .updateTable('auth_challenges')
      .set({ consumed_at: iso(now) })
      .where('nonce', '=', nonce)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', now)
      .returningAll()
      .executeTakeFirst();
    return row ? toChallenge(row) : null;
  }

  async createSession(session: SessionRecord, replacesId: string | null): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await ensureAccount(trx, session.subject);
      if (replacesId !== null) {
        await trx
          .updateTable('sessions')
          .set({ revoked_at: iso(session.createdAt) })
          .where('id', '=', replacesId)
          .where('revoked_at', 'is', null)
          .execute();
      }
      await trx
        .insertInto('sessions')
        .values({
          id: session.id,
          token_hash: session.tokenHash,
          subject: session.subject,
          chain_id: session.chainId,
          created_at: iso(session.createdAt),
          last_seen_at: iso(session.lastSeenAt),
          expires_at: iso(session.expiresAt),
        })
        .execute();
    });
  }

  async findSession(
    tokenHash: Buffer,
    now: Date,
    idleTtlMs: number,
  ): Promise<SessionRecord | null> {
    const row = await this.db
      .selectFrom('sessions')
      .selectAll()
      .where('token_hash', '=', tokenHash)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .where('last_seen_at', '>', new Date(now.getTime() - idleTtlMs))
      .executeTakeFirst();
    return row ? toSession(row) : null;
  }

  async touchSession(id: string, now: Date): Promise<void> {
    await this.db
      .updateTable('sessions')
      .set({ last_seen_at: iso(now) })
      .where('id', '=', id)
      .where('last_seen_at', '<', now)
      .execute();
  }

  async revokeSession(id: string, now: Date): Promise<number> {
    const result = await this.db
      .updateTable('sessions')
      .set({ revoked_at: iso(now) })
      .where('id', '=', id)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }

  async revokeSubjectSessions(subject: string, now: Date): Promise<number> {
    const result = await this.db
      .updateTable('sessions')
      .set({ revoked_at: iso(now) })
      .where('subject', '=', subject)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }

  async prune(now: Date, idleTtlMs: number): Promise<void> {
    await this.db
      .deleteFrom('auth_challenges')
      .where((eb) => eb.or([eb('expires_at', '<=', now), eb('consumed_at', 'is not', null)]))
      .execute();
    await this.db
      .deleteFrom('sessions')
      .where((eb) =>
        eb.or([
          eb('revoked_at', 'is not', null),
          eb('expires_at', '<=', now),
          eb('last_seen_at', '<=', new Date(now.getTime() - idleTtlMs)),
        ]),
      )
      .execute();
    await deleteUnusedWalletAccounts(this.db);
  }
}
