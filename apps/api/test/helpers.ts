import type { FastifyInstance } from 'fastify';

import { buildApp, loadConfig } from '../src/index';
import type { BuildAppOptions, Clock } from '../src/index';

export interface TestClock extends Clock {
  advance(ms: number): void;
}

/** Deterministic time and ids, so expiry and ordering can be asserted exactly. */
export function testClock(start = '2026-12-08T10:00:00.000Z'): TestClock {
  let time = Date.parse(start);
  let counter = 0;
  return {
    now: () => new Date(time),
    newId: () => `id-${String(++counter).padStart(4, '0')}`,
    advance: (ms) => {
      time += ms;
    },
  };
}

export async function buildTestApp(
  overrides: Partial<BuildAppOptions> & { env?: NodeJS.ProcessEnv } = {},
): Promise<FastifyInstance> {
  const { env, ...options } = overrides;
  const app = await buildApp({
    config: loadConfig({
      LOG_LEVEL: 'silent',
      MOOR_BUILD_TARGET: 'preview',
      AUTH_ALLOW_MOCK_SESSIONS: 'true',
      ...env,
    }),
    clock: testClock(),
    ...options,
  });
  await app.ready();
  return app;
}

export const ANVIL = 'eip155:31337';
export const ETH = 'eip155:31337/native';
export const MUSD = 'eip155:31337/erc20:0x1000000000000000000000000000000000000001';
export const MBTC = 'eip155:31337/erc20:0x1000000000000000000000000000000000000002';

/** The public https web app a production build must be configured with. */
export const PRODUCTION_WEB = {
  SIWE_DOMAIN: 'app.example',
  SIWE_URI: 'https://app.example',
  CORS_ORIGINS: 'https://app.example',
};

export const asAlice = { authorization: 'MockSession alice' };
export const asBob = { authorization: 'MockSession bob' };

export interface ErrorJson {
  error: { code: string; message: string; requestId: string; details?: { path: string }[] };
}
