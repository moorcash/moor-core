import type { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import type { MigrationResultSet } from 'kysely/migration';

import { MIGRATIONS } from './migrations';

export function createMigrator<DB>(db: Kysely<DB>): Migrator {
  return new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(MIGRATIONS) },
  });
}

/** Names of migrations the database has not applied yet. */
export async function pendingMigrations<DB>(db: Kysely<DB>): Promise<string[]> {
  const migrations = await createMigrator(db).getMigrations();
  return migrations.filter((migration) => !migration.executedAt).map((migration) => migration.name);
}

/** Throws the migration's own error if one failed, so callers cannot mistake a failed run for success. */
export function assertMigrated({ error, results = [] }: MigrationResultSet): string[] {
  if (error !== undefined) {
    const failed = results.find((result) => result.status === 'Error');
    if (!failed)
      throw error instanceof Error ? error : new Error('Migration failed', { cause: error });
    throw new Error(`Migration ${failed.migrationName} failed`, { cause: error });
  }
  return results.map((result) => `${result.direction.toLowerCase()} ${result.migrationName}`);
}
