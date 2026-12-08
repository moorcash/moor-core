import {
  listAssetsResponseSchema,
  listChainsResponseSchema,
  listRelayersResponseSchema,
} from '@moor/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ANVIL, ETH, MBTC, MUSD, buildTestApp } from './helpers';
import type { ErrorJson } from './helpers';

describe('chains, assets and relayers', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists only the local mock chain', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/chains' });
    const body = listChainsResponseSchema.parse(response.json());
    expect(body.mock).toBe(true);
    expect(body.items.map((chain) => chain.id)).toEqual([ANVIL]);
  });

  it('lists the mock asset allowlist', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/assets' });
    const body = listAssetsResponseSchema.parse(response.json());
    expect(body.mock).toBe(true);
    expect(body.items.map((asset) => asset.id)).toEqual([ETH, MUSD, MBTC]);
    expect(body.items.every((asset) => asset.mock)).toBe(true);
  });

  it('filters assets by chain', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/assets?chainId=eip155:4663' });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it('rejects a malformed chain id', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/assets?chainId=solana:abc' });
    expect(response.statusCode).toBe(400);
    const { error } = response.json<ErrorJson>();
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.details?.[0]?.path).toBe('querystring.chainId');
  });

  it('lists independent relayers and states that MOOR runs none', async () => {
    const response = await app.inject({ method: 'GET', url: `/v1/relayers?chainId=${ANVIL}` });
    const body = listRelayersResponseSchema.parse(response.json());
    expect(body.moorOperatesRelayers).toBe(false);
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.every((relayer) => !relayer.operatedByMoor && relayer.mock)).toBe(true);
  });

  it('returns no relayers for a chain none of them serve', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/relayers?chainId=eip155:4663' });
    expect(response.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it('rejects a malformed relayer filter', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/relayers?chainId=x' });
    expect(response.statusCode).toBe(400);
  });
});
