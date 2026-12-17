import { quoteResponseSchema } from '@moor/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ANVIL, ETH, MBTC, MUSD, buildTestApp } from './helpers';
import type { ErrorJson } from './helpers';

describe('quotes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  const quoteSend = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/v1/quotes/send', payload });
  const quoteSwap = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/v1/quotes/swap', payload });

  describe('POST /v1/quotes/send', () => {
    it('returns three separate charges with gas paid by the user and the fee not collectable', async () => {
      const response = await quoteSend({ chainId: ANVIL, assetId: MUSD, amount: '1234567' });
      expect(response.statusCode).toBe(200);
      const { quote } = quoteResponseSchema.parse(response.json());

      expect(quote).toMatchObject({
        kind: 'send',
        chainId: ANVIL,
        assetId: MUSD,
        amount: '1234567',
        toAssetId: null,
        relayerServiceFee: null,
        mock: true,
        expiresAt: '2026-12-08T10:01:00.000Z',
      });
      expect(quote.networkGas).toEqual({
        kind: 'networkGas',
        assetId: ETH,
        amount: '500000000000000',
        gasUnits: '500000',
        gasPrice: '1000000000',
        estimate: true,
        paidBy: 'user',
        sponsoredByMoor: false,
      });
      // Private Send is free.
      expect(quote.protocolFee).toMatchObject({
        assetId: MUSD,
        amount: '0',
        bps: 0,
        rounding: 'half-up',
        collection: 'not-applicable',
        collectionBlockedBy: null,
      });
      expect(quote).not.toHaveProperty('total');
    });

    it("adds the chosen relayer's own fee as a separate, non-MOOR charge", async () => {
      const response = await quoteSend({
        chainId: ANVIL,
        assetId: MUSD,
        amount: '1234567',
        relayerId: 'mock-relayer-a',
      });
      const { quote } = quoteResponseSchema.parse(response.json());
      // 0.05% of 1 234 567, rounded up so the user never sees less than the relayer asks.
      expect(quote.relayerServiceFee).toEqual({
        kind: 'relayerServiceFee',
        relayerId: 'mock-relayer-a',
        assetId: MUSD,
        amount: '618',
        paidTo: 'independentRelayer',
        moorRevenue: false,
        payment: 'not-available',
      });
      expect(quote.protocolFee.amount).toBe('0');
    });

    it.each([
      [{ relayerId: 'nobody' }, 'UNKNOWN_RELAYER'],
      [{ relayerId: 'mock-relayer-b' }, 'RELAYER_FEE_UNPUBLISHED'],
      [
        { assetId: 'eip155:31337/erc20:0x2000000000000000000000000000000000000000' },
        'UNSUPPORTED_ASSET',
      ],
      [{ chainId: 'eip155:1', assetId: 'eip155:1/native' }, 'UNSUPPORTED_CHAIN'],
      [{ assetId: 'eip155:1/native' }, 'UNSUPPORTED_ASSET'],
      [{ amount: '0' }, 'VALIDATION_FAILED'],
      [{ amount: '-5' }, 'VALIDATION_FAILED'],
      [{ amount: '1.5' }, 'VALIDATION_FAILED'],
      [{ recipient: '0xabc' }, 'VALIDATION_FAILED'],
    ])('rejects %j with %s', async (change, code) => {
      const response = await quoteSend({
        chainId: ANVIL,
        assetId: MUSD,
        amount: '1000',
        ...change,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<ErrorJson>().error.code).toBe(code);
    });

    it('rejects a missing body', async () => {
      const response = await app.inject({ method: 'POST', url: '/v1/quotes/send' });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('POST /v1/quotes/swap', () => {
    it('charges 0.20% on the input, names the output asset and quotes no output amount', async () => {
      const response = await quoteSwap({
        chainId: ANVIL,
        fromAssetId: MUSD,
        toAssetId: MBTC,
        amount: '1234825',
      });
      expect(response.statusCode).toBe(200);
      const { quote } = quoteResponseSchema.parse(response.json());
      expect(quote).toMatchObject({ kind: 'swap', assetId: MUSD, toAssetId: MBTC });
      expect(quote.networkGas.amount).toBe('750000000000000');
      // 0.20% of 1 234 825 is 2 469.65, rounded to the nearest unit as the pool does.
      expect(quote.protocolFee).toMatchObject({
        amount: '2470',
        bps: 20,
        rounding: 'half-up',
        collection: 'not-available',
        collectionBlockedBy: 'F-15',
      });
      expect(Object.keys(quote)).not.toContain('toAmount');
    });

    it.each([
      [{ toAssetId: MUSD }, 'VALIDATION_FAILED'],
      [
        { toAssetId: 'eip155:31337/erc20:0x2000000000000000000000000000000000000000' },
        'UNSUPPORTED_ASSET',
      ],
      [{ relayerId: 'nobody' }, 'UNKNOWN_RELAYER'],
      [{ amount: '0' }, 'VALIDATION_FAILED'],
    ])('rejects %j with %s', async (change, code) => {
      const response = await quoteSwap({
        chainId: ANVIL,
        fromAssetId: MUSD,
        toAssetId: MBTC,
        amount: '1000',
        ...change,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<ErrorJson>().error.code).toBe(code);
    });
  });
});
