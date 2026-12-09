import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { inject } from 'vitest';

import { assertMigrated, connectDatabase, createMigrator } from '../../src/index';
import type { DatabaseHandle } from '../../src/index';

export interface TestDatabase extends DatabaseHandle {
  url: string;
  /** Closes the pool and drops the database. */
  drop(): Promise<void>;
}

async function admin<T>(action: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: inject('postgresAdminUrl') });
  await client.connect();
  try {
    return await action(client);
  } finally {
    await client.end();
  }
}

/** A fresh, isolated database on the test server, migrated unless asked not to. */
export async function createTestDatabase({ migrate = true } = {}): Promise<TestDatabase> {
  const name = `moor_test_${randomBytes(6).toString('hex')}`;
  await admin((client) => client.query(`CREATE DATABASE ${name}`));
  const url = new URL(inject('postgresAdminUrl'));
  url.pathname = `/${name}`;
  const handle = connectDatabase({ connectionString: url.toString(), maxConnections: 5 });
  if (migrate) assertMigrated(await createMigrator(handle.db).migrateToLatest());
  return {
    ...handle,
    url: url.toString(),
    drop: async () => {
      await handle.close();
      await admin((client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}
