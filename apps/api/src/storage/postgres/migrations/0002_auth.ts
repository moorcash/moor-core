import { sql } from 'kysely';
import type { Kysely } from 'kysely';

const ADDRESS = String.raw`'^0x[0-9a-f]{40}$'`;

const UP = [
  // Sign-in challenges (EIP-4361). A row only proves that a nonce was issued for an address; it is deleted soon after
  // it expires or is used. The signature is checked and dropped, never stored.
  `CREATE TABLE auth_challenges (
     nonce text PRIMARY KEY CHECK (nonce ~ '^[A-Za-z0-9]{32,128}$'),
     address text NOT NULL CHECK (address ~ ${ADDRESS}),
     chain_id bigint NOT NULL CHECK (chain_id > 0),
     domain text NOT NULL CHECK (length(domain) BETWEEN 1 AND 255),
     uri text NOT NULL CHECK (length(uri) BETWEEN 1 AND 2048),
     issued_at timestamptz NOT NULL,
     expires_at timestamptz NOT NULL CHECK (expires_at > issued_at),
     consumed_at timestamptz
   )`,
  `CREATE INDEX auth_challenges_address_idx ON auth_challenges (address, expires_at) WHERE consumed_at IS NULL`,
  `CREATE INDEX auth_challenges_expires_at_idx ON auth_challenges (expires_at)`,

  // Sessions hold only the SHA-256 of the token; the token itself lives in the client's cookie. No IP or user agent.
  `CREATE TABLE sessions (
     id uuid PRIMARY KEY,
     token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
     subject text NOT NULL REFERENCES accounts (subject) ON DELETE CASCADE,
     chain_id bigint NOT NULL CHECK (chain_id > 0),
     created_at timestamptz NOT NULL,
     last_seen_at timestamptz NOT NULL CHECK (last_seen_at >= created_at),
     expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
     revoked_at timestamptz
   )`,
  `CREATE INDEX sessions_subject_idx ON sessions (subject) WHERE revoked_at IS NULL`,
  `CREATE INDEX sessions_expires_at_idx ON sessions (expires_at)`,
];

const DOWN = ['DROP TABLE sessions', 'DROP TABLE auth_challenges'];

async function run(db: Kysely<unknown>, statements: readonly string[]): Promise<void> {
  for (const statement of statements) {
    await sql.raw(statement).execute(db);
  }
}

export const up = (db: Kysely<unknown>): Promise<void> => run(db, UP);
export const down = (db: Kysely<unknown>): Promise<void> => run(db, DOWN);
