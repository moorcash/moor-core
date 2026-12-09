import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

/**
 * Development and test only: a real Postgres server from the embedded-postgres package, for machines without
 * Docker. Never used by the API itself or shipped in a build.
 */

/** Gitignored folder for local database files, at the repository root. */
export const LOCAL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.local');

export interface ClusterSettings {
  dataDir: string;
  port: number;
  user: string;
  password: string;
}

interface Binaries {
  pg_ctl: string;
}

/** The pg_ctl binary that ships in the same platform package embedded-postgres uses. */
async function binaries(): Promise<Binaries> {
  const require = createRequire(fileURLToPath(import.meta.resolve('embedded-postgres')));
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const entry = require.resolve(`@embedded-postgres/${platform}-${process.arch}`);
  return (await import(pathToFileURL(entry).href)) as Binaries;
}

function run(command: string, args: string[]): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    // stdio is ignored so the server that pg_ctl leaves running does not hold this process's pipes open.
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => {
      resolvePromise(code ?? 1);
    });
  });
}

/** Creates the cluster on first use. The URL's user becomes the cluster superuser. */
export async function initialiseCluster({
  dataDir,
  port,
  user,
  password,
}: ClusterSettings): Promise<boolean> {
  if (existsSync(join(dataDir, 'PG_VERSION'))) return false;
  await mkdir(dataDir, { recursive: true });
  const cluster = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user,
    password,
    authMethod: 'scram-sha-256',
    persistent: true,
    onLog: () => undefined,
  });
  await cluster.initialise();
  return true;
}

/** Starts the server in the background; it keeps running after this process exits. */
export async function startCluster({ dataDir, port }: ClusterSettings): Promise<void> {
  const { pg_ctl } = await binaries();
  const logFile = join(dataDir, '..', 'postgres.log');
  const code = await run(pg_ctl, [
    '-D',
    dataDir,
    '-l',
    logFile,
    '-o',
    `-p ${String(port)}`,
    '-w',
    'start',
  ]);
  if (code !== 0)
    throw new Error(`Postgres did not start (pg_ctl exit ${String(code)}). See ${logFile}`);
}

export async function stopCluster({ dataDir }: ClusterSettings): Promise<boolean> {
  const { pg_ctl } = await binaries();
  return (await run(pg_ctl, ['-D', dataDir, '-m', 'fast', '-w', 'stop'])) === 0;
}

export async function clusterRunning({ dataDir }: ClusterSettings): Promise<boolean> {
  if (!existsSync(join(dataDir, 'PG_VERSION'))) return false;
  const { pg_ctl } = await binaries();
  return (await run(pg_ctl, ['-D', dataDir, 'status'])) === 0;
}

/** Creates the database if it is missing. Database names come from our own config, never from a request. */
export async function ensureDatabase(adminUrl: string, name: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount) return false;
    await client.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);
    return true;
  } finally {
    await client.end();
  }
}

/** Same server and credentials, connected to the maintenance database. */
export function adminUrlOf(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.pathname = '/postgres';
  return url.toString();
}

/** A throwaway server for one test run; its files are deleted when it stops. */
export async function startEphemeralCluster(
  port: number,
): Promise<{ url: string; stop: () => Promise<void> }> {
  const dataDir = join(LOCAL_DIR, `postgres-test-${String(process.pid)}`);
  const cluster = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: 'moor_test',
    password: 'moor_test',
    authMethod: 'scram-sha-256',
    // Files are removed below instead: on Windows the server's processes release them a moment after it exits.
    persistent: true,
    onLog: () => undefined,
  });
  await rm(dataDir, { recursive: true, force: true });
  await cluster.initialise();
  await cluster.start();
  return {
    url: `postgres://moor_test:moor_test@localhost:${String(port)}/postgres`,
    stop: async () => {
      await cluster.stop();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    },
  };
}
