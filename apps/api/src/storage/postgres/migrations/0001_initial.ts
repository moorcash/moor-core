import { sql } from 'kysely';
import type { Kysely } from 'kysely';

// Formats mirror the shared zod schemas, so a row the API could never have produced is refused by the database too.
const ID = String.raw`'^[A-Za-z0-9_-]{1,64}$'`;
const SUBJECT = String.raw`'^[A-Za-z0-9_:.-]{1,128}$'`;
const CHAIN_ID = String.raw`'^eip155:[1-9][0-9]{0,15}$'`;
const ASSET_ID = String.raw`'^eip155:[1-9][0-9]{0,15}/(native|erc20:0x[0-9a-f]{40})$'`;
const KINDS = `('deposit', 'withdraw', 'send', 'receive', 'swap')`;
const STATES = `('draft', 'quoted', 'awaiting-signature', 'proving', 'submitted', 'confirmed', 'failed', 'cancelled', 'refunded')`;
const MAX_UINT256 =
  '115792089237316195423570985008687907853269984665640564039457584007913129639935';

const UP = [
  // The only identity table. A subject is the caller id from the auth provider: 'evm:<lowercase address>' for a
  // wallet session, a plain name for a mock session. No IP, user agent or email.
  `CREATE TABLE accounts (
     subject text PRIMARY KEY CHECK (subject ~ ${SUBJECT}),
     created_at timestamptz NOT NULL DEFAULT now()
   )`,

  // Quotes carry no owner. The full quote is kept as issued and re-validated on read.
  `CREATE TABLE quotes (
     id text PRIMARY KEY CHECK (id ~ ${ID}),
     kind text NOT NULL CHECK (kind IN ${KINDS}),
     chain_id text NOT NULL CHECK (chain_id ~ ${CHAIN_ID}),
     asset_id text NOT NULL CHECK (asset_id ~ ${ASSET_ID}),
     to_asset_id text CHECK (to_asset_id ~ ${ASSET_ID}),
     amount numeric(78, 0) NOT NULL CHECK (amount >= 0 AND amount <= ${MAX_UINT256}),
     body jsonb NOT NULL,
     mock boolean NOT NULL,
     expires_at timestamptz NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     CHECK ((kind = 'swap') = (to_asset_id IS NOT NULL))
   )`,
  `CREATE INDEX quotes_expires_at_idx ON quotes (expires_at)`,

  // Public lifecycle data only: no recipient, note, nullifier, proof or key ever has a column here (ADR-0010).
  `CREATE TABLE transactions (
     id text PRIMARY KEY CHECK (id ~ ${ID}),
     seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
     owner text NOT NULL REFERENCES accounts (subject) ON DELETE CASCADE,
     kind text NOT NULL CHECK (kind IN ${KINDS}),
     state text NOT NULL CHECK (state IN ${STATES}),
     chain_id text NOT NULL CHECK (chain_id ~ ${CHAIN_ID}),
     asset_id text NOT NULL CHECK (asset_id ~ ${ASSET_ID}),
     to_asset_id text CHECK (to_asset_id ~ ${ASSET_ID}),
     amount numeric(78, 0) NOT NULL CHECK (amount > 0 AND amount <= ${MAX_UINT256}),
     -- No foreign key: quotes are deleted after they expire, but the transaction keeps the id it was bound to.
     quote_id text CHECK (quote_id ~ ${ID}),
     -- Number of history entries; the compare-and-set token for state transitions.
     revision integer NOT NULL CHECK (revision >= 1),
     mock boolean NOT NULL,
     created_at timestamptz NOT NULL,
     updated_at timestamptz NOT NULL CHECK (updated_at >= created_at),
     CHECK ((kind = 'swap') = (to_asset_id IS NOT NULL)),
     UNIQUE (id, owner)
   )`,
  `CREATE INDEX transactions_owner_seq_idx ON transactions (owner, seq DESC)`,

  // History of every transaction, and the source of the activity feed.
  `CREATE TABLE transaction_state_changes (
     event_seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     transaction_id text NOT NULL,
     owner text NOT NULL,
     position integer NOT NULL CHECK (position >= 0),
     state text NOT NULL CHECK (state IN ${STATES}),
     at timestamptz NOT NULL,
     UNIQUE (transaction_id, position),
     FOREIGN KEY (transaction_id, owner) REFERENCES transactions (id, owner) ON DELETE CASCADE
   )`,
  `CREATE INDEX transaction_state_changes_owner_idx ON transaction_state_changes (owner, event_seq DESC)`,
];

const DOWN = [
  'DROP TABLE transaction_state_changes',
  'DROP TABLE transactions',
  'DROP TABLE quotes',
  'DROP TABLE accounts',
];

async function run(db: Kysely<unknown>, statements: readonly string[]): Promise<void> {
  for (const statement of statements) {
    await sql.raw(statement).execute(db);
  }
}

export const up = (db: Kysely<unknown>): Promise<void> => run(db, UP);
export const down = (db: Kysely<unknown>): Promise<void> => run(db, DOWN);
