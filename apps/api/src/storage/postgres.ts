import type { Repositories } from './index';

export interface PostgresAdapterOptions {
  /** Read from the environment at startup; never logged. */
  connectionString: string;
  maxConnections?: number;
  statementTimeoutMs?: number;
}

/**
 * Contract for the Postgres storage adapter. It is not implemented: no schema or migration exists yet, and a
 * production build has no storage until it is. An implementation must:
 *
 * - implement every repository in `Repositories` and `ping()` (a `SELECT 1` within a short timeout), and `close()`
 *   to drain the pool on shutdown;
 * - use parameterised queries only, and a least-privilege database role without DDL rights at runtime;
 * - implement `TransactionRepository.replace` as one conditional statement
 *   (`UPDATE ... WHERE id = $id AND owner = $owner AND state = $state AND updated_at = $updatedAt`) and write
 *   the matching activity item in the same database transaction;
 * - scope every read and write by owner;
 * - store public lifecycle data only: no keys, seeds, notes, nullifiers, proofs or detection-capable secrets
 *   (ADR-0010), and no client IP addresses.
 *
 * Whether the server should keep per-user transaction history at all is open (ADR-0010, item 2 keeps history on
 * the user's device); that question must be settled before this adapter is built.
 */
export type CreatePostgresRepositories = (options: PostgresAdapterOptions) => Promise<Repositories>;

export const createPostgresRepositories: CreatePostgresRepositories = () =>
  Promise.reject(new Error('The Postgres storage adapter is not implemented yet.'));
