import { Kysely, PostgresDialect } from 'kysely';
import type { ColumnType, Generated } from 'kysely';
import pg from 'pg';

/** Table types for the query builder. They follow migrations/; change both together. */
export interface Database {
  accounts: {
    subject: string;
    created_at: Generated<Date>;
  };
  quotes: {
    id: string;
    kind: string;
    chain_id: string;
    asset_id: string;
    to_asset_id: string | null;
    /** numeric(78,0): node-postgres returns it as a decimal string, so no amount ever passes through a float. */
    amount: string;
    body: ColumnType<unknown, string, string>;
    mock: boolean;
    expires_at: ColumnType<Date, string, string>;
    created_at: Generated<Date>;
  };
  transactions: {
    id: string;
    seq: Generated<string>;
    owner: string;
    kind: string;
    state: string;
    chain_id: string;
    asset_id: string;
    to_asset_id: string | null;
    amount: string;
    quote_id: string | null;
    revision: number;
    mock: boolean;
    created_at: ColumnType<Date, string, string>;
    updated_at: ColumnType<Date, string, string>;
  };
  transaction_state_changes: {
    event_seq: Generated<string>;
    transaction_id: string;
    owner: string;
    position: number;
    state: string;
    at: ColumnType<Date, string, string>;
  };
  auth_challenges: {
    nonce: string;
    address: string;
    /** bigint: node-postgres returns it as a string. */
    chain_id: ColumnType<string, number, number>;
    domain: string;
    uri: string;
    issued_at: ColumnType<Date, string, string>;
    expires_at: ColumnType<Date, string, string>;
    consumed_at: ColumnType<Date | null, string | null, string | null>;
  };
  sessions: {
    id: string;
    token_hash: Buffer;
    subject: string;
    chain_id: ColumnType<string, number, number>;
    created_at: ColumnType<Date, string, string>;
    last_seen_at: ColumnType<Date, string, string>;
    expires_at: ColumnType<Date, string, string>;
    revoked_at: ColumnType<Date | null, string | null, string | null>;
  };
}

export interface DatabaseOptions {
  /** Read from the environment at startup; never logged. */
  connectionString: string;
  maxConnections?: number;
  /**
   * Upper bound for any single statement, so a stuck query cannot hold a request or a pool slot forever. 0 means no
   * limit, for migrations.
   */
  statementTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Called when a pooled connection fails outside a statement, for example because the server restarted. */
  onConnectionError?: (error: Error) => void;
}

export interface DatabaseHandle {
  db: Kysely<Database>;
  /** Drains the pool. In-flight queries finish first. */
  close: () => Promise<void>;
}

export function connectDatabase({
  connectionString,
  maxConnections = 10,
  statementTimeoutMs = 5_000,
  connectTimeoutMs = 5_000,
  onConnectionError,
}: DatabaseOptions): DatabaseHandle {
  const pool = new pg.Pool({
    connectionString,
    max: maxConnections,
    statement_timeout: statementTimeoutMs,
    connectionTimeoutMillis: connectTimeoutMs,
    idleTimeoutMillis: 30_000,
    application_name: 'moor-api',
  });
  // A connection the server drops would otherwise crash the process with an unhandled 'error' event: the pool only
  // listens while a connection is idle, and a checked-out one can sit between statements of a transaction. The
  // statement in flight still fails on its own, the pool discards the broken connection, and the next query opens a
  // new one.
  pool.on('connect', (client) => {
    client.on('error', (error) => onConnectionError?.(error));
  });
  // Already reported by the connection's own listener above.
  pool.on('error', () => undefined);

  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  return { db, close: () => db.destroy() };
}
