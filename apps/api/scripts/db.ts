/**
 * Local database workflow. Usage: tsx scripts/db.ts <command>
 *
 *   start            create (first run) and start the embedded Postgres server in .local/postgres
 *   stop             stop it
 *   status           say whether it runs, and which migrations are pending
 *   migrate [dir]    apply migrations: latest (default), up (one step) or down (one step, preview builds only)
 *   seed             add the development mock data (preview builds only)
 *   reset            undo every migration, migrate again and seed (preview builds only)
 *
 * status, migrate, seed and reset connect with MIGRATION_DATABASE_URL when it is set, else DATABASE_URL, whichever
 * server it names (embedded, Docker or CI). A deployment sets MIGRATION_DATABASE_URL to the role that owns the schema
 * and DATABASE_URL to a role that may only read and write rows. start and stop only manage the embedded server; with
 * Docker use `docker compose up -d` instead.
 */
import { join } from 'node:path';

import { NO_MIGRATIONS } from 'kysely/migration';

import {
  assertMigrated,
  connectDatabase,
  createMigrator,
  pendingMigrations,
} from '../src/storage/postgres';
import { seedDevelopmentData } from '../src/storage/postgres/seed';
import {
  LOCAL_DIR,
  adminUrlOf,
  clusterRunning,
  ensureDatabase,
  initialiseCluster,
  startCluster,
  stopCluster,
} from './embedded-postgres';
import type { ClusterSettings } from './embedded-postgres';

const databaseUrl = process.env.DATABASE_URL ?? '';
const migrationUrl = process.env.MIGRATION_DATABASE_URL || databaseUrl;

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

function clusterSettings(): ClusterSettings {
  const url = new URL(databaseUrl);
  return {
    dataDir: join(LOCAL_DIR, 'postgres'),
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

function databaseName(): string {
  return decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
}

function requirePreview(command: string, effect: string): void {
  if (process.env.MOOR_BUILD_TARGET !== 'preview') {
    throw new Error(`"${command}" ${effect} and only runs with MOOR_BUILD_TARGET=preview.`);
  }
}

async function withDatabase<T>(
  action: (handle: ReturnType<typeof connectDatabase>) => Promise<T>,
): Promise<T> {
  // No statement timeout: a migration that rewrites or indexes a large table may rightly run for minutes.
  const handle = connectDatabase({
    connectionString: migrationUrl,
    maxConnections: 2,
    statementTimeoutMs: 0,
  });
  try {
    return await action(handle);
  } finally {
    await handle.close();
  }
}

async function start(): Promise<void> {
  const settings = clusterSettings();
  if (await initialiseCluster(settings)) say(`Created a Postgres cluster in ${settings.dataDir}`);
  if (await clusterRunning(settings)) {
    say('Postgres is already running.');
  } else {
    await startCluster(settings);
    say(`Postgres is running on port ${String(settings.port)}.`);
  }
  if (await ensureDatabase(adminUrlOf(databaseUrl), databaseName())) {
    say(`Created database ${databaseName()}.`);
  }
}

async function stop(): Promise<void> {
  say((await stopCluster(clusterSettings())) ? 'Postgres stopped.' : 'Postgres was not running.');
}

async function status(): Promise<void> {
  say(
    `Embedded Postgres: ${(await clusterRunning(clusterSettings())) ? 'running' : 'not running'}`,
  );
  const pending = await withDatabase(({ db }) => pendingMigrations(db));
  say(
    pending.length === 0 ? 'Migrations: up to date' : `Pending migrations: ${pending.join(', ')}`,
  );
}

async function migrate(direction = 'latest'): Promise<void> {
  const lines = await withDatabase(({ db }) => {
    const migrator = createMigrator(db);
    switch (direction) {
      case 'latest':
        return migrator.migrateToLatest().then(assertMigrated);
      case 'up':
        return migrator.migrateUp().then(assertMigrated);
      case 'down':
        requirePreview('migrate down', 'drops tables and their data');
        return migrator.migrateDown().then(assertMigrated);
      default:
        throw new Error(`Unknown migration direction "${direction}". Use latest, up or down.`);
    }
  });
  say(lines.length === 0 ? 'Nothing to migrate.' : lines.join('\n'));
}

async function seed(): Promise<void> {
  requirePreview('seed', 'writes mock data');
  const created = await withDatabase(({ db }) => seedDevelopmentData(db));
  say(created.length === 0 ? 'Seed data already present.' : `Seeded: ${created.join(', ')}`);
}

async function reset(): Promise<void> {
  requirePreview('reset', 'drops every table and writes mock data');
  await withDatabase(async ({ db }) => {
    const migrator = createMigrator(db);
    say(assertMigrated(await migrator.migrateTo(NO_MIGRATIONS)).join('\n'));
    say(assertMigrated(await migrator.migrateToLatest()).join('\n'));
  });
  await seed();
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return 'Database command failed';
  const reason = error.message || (error as { code?: string }).code || error.name;
  return error.cause === undefined ? reason : `${reason}: ${describe(error.cause)}`;
}

const commands: Record<string, (arg?: string) => Promise<void>> = {
  start,
  stop,
  status,
  migrate,
  seed,
  reset,
};

const [name = '', arg] = process.argv.slice(2);
const command = commands[name];
if (!command) {
  console.error(`Unknown command "${name}". Use one of: ${Object.keys(commands).join(', ')}.`);
  process.exit(2);
}
if (!databaseUrl) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env at the repository root.');
  process.exit(2);
}
try {
  await command(arg);
} catch (error) {
  // Messages only, no stack or config dump; node-postgres messages never include the password.
  console.error(describe(error));
  process.exitCode = 1;
}
