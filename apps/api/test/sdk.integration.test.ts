import { API_ROUTES } from '@moor/shared';
import type { ApiRouteName } from '@moor/shared';
import { MoorApiClient, MoorApiError, MoorContractError } from '@moor/sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ANVIL, ETH, MBTC, MUSD, buildTestApp } from './helpers';

/**
 * The API and the SDK are built from the same shared contract. These tests run the real app on a loopback port and
 * drive it through the SDK, so any drift between the two shows up as a failed call or a MoorContractError.
 */
describe('SDK against the running API', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let alice: MoorApiClient;
  let anonymous: MoorApiClient;

  beforeAll(async () => {
    app = await buildTestApp();
    baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    alice = new MoorApiClient({ baseUrl, authorization: () => 'MockSession alice' });
    anonymous = new MoorApiClient({ baseUrl });
  });

  afterAll(async () => {
    await app.close();
  });

  it('registers every route in the shared contract with its method', () => {
    for (const [name, route] of Object.entries(API_ROUTES)) {
      expect(app.hasRoute({ method: route.method, url: route.path }), name).toBe(true);
    }
  });

  it('answers health and readiness', async () => {
    await expect(anonymous.health()).resolves.toEqual({ status: 'ok', mock: true });
    await expect(anonymous.ready()).resolves.toEqual({
      status: 'ready',
      checks: { storage: true },
    });
  });

  it('lists the mock chain, assets and independent relayers', async () => {
    const chains = await anonymous.listChains();
    expect(chains.items.map((chain) => chain.id)).toEqual([ANVIL]);

    const assets = await anonymous.listAssets({ chainId: ANVIL });
    expect(assets.items.map((asset) => asset.id)).toEqual(
      expect.arrayContaining([ETH, MUSD, MBTC]),
    );

    const relayers = await anonymous.listRelayers({ chainId: ANVIL });
    expect(relayers.moorOperatesRelayers).toBe(false);
    expect(relayers.items.every((relayer) => !relayer.operatedByMoor)).toBe(true);
  });

  it('quotes a send as three separate charges with no total', async () => {
    const { quote } = await anonymous.quoteSend({
      chainId: ANVIL,
      assetId: MUSD,
      amount: '1000000',
      relayerId: 'mock-relayer-a',
    });
    expect(quote.networkGas).toMatchObject({ paidBy: 'user', sponsoredByMoor: false });
    expect(quote.relayerServiceFee).toMatchObject({ moorRevenue: false });
    expect(quote.protocolFee).toMatchObject({
      amount: '1000',
      bps: 10,
      collection: 'not-available',
      collectionBlockedBy: 'ADR-0011',
    });
    expect(quote).not.toHaveProperty('total');
  });

  it('quotes a swap at 0.20% without an output amount', async () => {
    const { quote } = await anonymous.quoteSwap({
      chainId: ANVIL,
      fromAssetId: MUSD,
      toAssetId: MBTC,
      amount: '1000000',
    });
    expect(quote.protocolFee).toMatchObject({ amount: '2000', bps: 20 });
    expect(quote.toAssetId).toBe(MBTC);
  });

  it('walks a send through its lifecycle with a session', async () => {
    const { transaction: draft } = await alice.createTransaction({
      kind: 'send',
      chainId: ANVIL,
      assetId: MUSD,
      amount: '500',
    });
    expect(draft.state).toBe('draft');

    const { quote } = await alice.quoteSend({ chainId: ANVIL, assetId: MUSD, amount: '500' });
    const steps = [
      { to: 'quoted', quoteId: quote.id },
      { to: 'awaiting-signature' },
      { to: 'proving' },
      { to: 'submitted' },
      { to: 'confirmed' },
    ] as const;
    for (const step of steps) {
      const { transaction } = await alice.transitionTransaction(draft.id, step);
      expect(transaction.state).toBe(step.to);
    }

    const { transaction } = await alice.getTransaction(draft.id);
    expect(transaction.history.map((entry) => entry.state)).toEqual([
      'draft',
      'quoted',
      'awaiting-signature',
      'proving',
      'submitted',
      'confirmed',
    ]);

    const list = await alice.listTransactions({ state: 'confirmed' });
    expect(list.items.map((item) => item.id)).toContain(draft.id);

    const activity = await alice.listActivity();
    expect(activity.items.some((item) => item.transactionId === draft.id)).toBe(true);
  });

  it('surfaces API errors as MoorApiError with the envelope code', async () => {
    const error = await anonymous.listTransactions().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MoorApiError);
    expect(error).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });

    const invalid = await alice
      .transitionTransaction('tx_missing', { to: 'cancelled' })
      .catch((caught: unknown) => caught);
    expect(invalid).toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('answers 401 on every session route when called without a session', async () => {
    const sessionRoutes = (Object.keys(API_ROUTES) as ApiRouteName[]).filter(
      (name) => 'session' in API_ROUTES[name],
    );
    expect(sessionRoutes.length).toBeGreaterThan(0);
    for (const name of sessionRoutes) {
      const route = API_ROUTES[name];
      const response = await fetch(`${baseUrl}${route.path.replace(':id', 'tx_1')}`, {
        method: route.method,
      });
      expect(response.status, name).toBe(401);
    }
  });

  it('stops invalid requests and stray fields before they leave the client', async () => {
    await expect(
      anonymous.quoteSend({ chainId: ANVIL, assetId: MUSD, amount: '0' }),
    ).rejects.toBeInstanceOf(MoorContractError);

    // Strict request schemas refuse unknown fields, so a stray key never reaches the wire.
    const sneaky = { chainId: ANVIL, assetId: MUSD, amount: '1', viewingKey: 'x' };
    await expect(anonymous.quoteSend(sneaky)).rejects.toBeInstanceOf(MoorContractError);
  });
});
