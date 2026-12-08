import { isSecretFieldName } from '@moor/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ANVIL, MUSD, asAlice, buildTestApp } from './helpers';
import type { ErrorJson } from './helpers';

describe('isSecretFieldName', () => {
  it.each([
    'key',
    'secret',
    'clientSecret',
    'mnemonic',
    'seed',
    'seed_phrase',
    'privateKey',
    'private_key',
    'spendingKey',
    'viewingKey',
    'Viewing-Key',
    'incomingViewingKey',
    'ivk',
    'IVK',
    'ovk',
    'nk',
    'nullifierKey',
    'detectionKey',
    'dtk',
    'apiKey',
    'xprv',
  ])('rejects %s', (name) => {
    expect(isSecretFieldName(name)).toBe(true);
  });

  it.each([
    'amount',
    'chainId',
    'assetId',
    'relayerId',
    'seedRound',
    'publicKey',
    'idempotencyKey',
    'kind',
  ])('allows %s', (name) => {
    expect(isSecretFieldName(name)).toBe(false);
  });
});

describe('secret guard hook', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(['viewingKey', 'ivk', 'nk', 'detectionKey', 'mnemonic', 'seed', 'secret', 'key'])(
    'rejects a body carrying %s before validation or the handler runs',
    async (field) => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/quotes/send',
        payload: {
          chainId: ANVIL,
          assetId: MUSD,
          amount: '1',
          wallet: { [field]: 'top-secret-value' },
        },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<ErrorJson>().error.code).toBe('KEY_MATERIAL_REJECTED');
      expect(response.body).not.toContain('top-secret-value');
    },
  );

  it('rejects a body nested too deeply to check', async () => {
    let nested: Record<string, unknown> = { leaf: 1 };
    for (let depth = 0; depth < 40; depth += 1) nested = { next: nested };
    const response = await app.inject({
      method: 'POST',
      url: '/v1/quotes/send',
      payload: { chainId: ANVIL, assetId: MUSD, amount: '1', nested },
    });
    expect(response.json<ErrorJson>().error.code).toBe('KEY_MATERIAL_REJECTED');
  });

  it('rejects key material in a query string', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/assets?viewingKey=abc' });
    expect(response.statusCode).toBe(400);
    expect(response.json<ErrorJson>().error.code).toBe('KEY_MATERIAL_REJECTED');
  });

  it('rejects key material even on authenticated routes, before the session check matters', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: asAlice,
      payload: { kind: 'send', chainId: ANVIL, assetId: MUSD, amount: '1', spendingKey: 'x' },
    });
    expect(response.json<ErrorJson>().error.code).toBe('KEY_MATERIAL_REJECTED');
  });

  it('lets ordinary bodies through', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/quotes/send',
      payload: { chainId: ANVIL, assetId: MUSD, amount: '1' },
    });
    expect(response.statusCode).toBe(200);
  });
});
