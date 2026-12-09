import { createServer } from 'node:net';

import type { TestProject } from 'vitest/node';

import { startEphemeralCluster } from '../../scripts/embedded-postgres';

declare module 'vitest' {
  export interface ProvidedContext {
    /** A server where tests may create and drop databases, connected to its maintenance database. */
    postgresAdminUrl: string;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('No free port'));
      });
    });
  });
}

export default async function setup(
  project: TestProject,
): Promise<(() => Promise<void>) | undefined> {
  const external = process.env.TEST_DATABASE_URL;
  if (external) {
    project.provide('postgresAdminUrl', external);
    return undefined;
  }
  const cluster = await startEphemeralCluster(await freePort());
  project.provide('postgresAdminUrl', cluster.url);
  return cluster.stop;
}
