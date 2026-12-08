import { describe, expect, it } from 'vitest';

import {
  API_ROUTES,
  apiErrorEnvelopeSchema,
  createTransactionRequestSchema,
  listRelayersResponseSchema,
  listTransactionsQuerySchema,
  sendQuoteRequestSchema,
  swapQuoteRequestSchema,
  transactionSchema,
} from '../src/index';

const USDC = 'eip155:31337/erc20:0x00000000000000000000000000000000000000aa';
const OTHER = 'eip155:31337/erc20:0x00000000000000000000000000000000000000bb';

describe('API contract', () => {
  it('lists every route once with a unique method and path', () => {
    const keys = Object.values(API_ROUTES).map((route) => `${route.method} ${route.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('POST /v1/transactions/:id/transitions');
  });

  it('defaults optional request fields and rejects unknown ones', () => {
    expect(
      sendQuoteRequestSchema.parse({ chainId: 'eip155:31337', assetId: USDC, amount: '1' }),
    ).toMatchObject({ relayerId: null });
    expect(
      sendQuoteRequestSchema.safeParse({
        chainId: 'eip155:31337',
        assetId: USDC,
        amount: '1',
        recipient: 'someone',
      }).success,
    ).toBe(false);
  });

  it('rejects zero amounts and same-asset swaps', () => {
    const base = { chainId: 'eip155:31337', fromAssetId: USDC, toAssetId: OTHER };
    expect(swapQuoteRequestSchema.safeParse({ ...base, amount: '0' }).success).toBe(false);
    expect(swapQuoteRequestSchema.safeParse({ ...base, amount: '5' }).success).toBe(true);
    expect(
      swapQuoteRequestSchema.safeParse({ ...base, toAssetId: USDC, amount: '5' }).success,
    ).toBe(false);
  });

  it('does not let clients create receives, and ties toAssetId to swaps', () => {
    const base = { chainId: 'eip155:31337', assetId: USDC, amount: '5' };
    expect(createTransactionRequestSchema.safeParse({ ...base, kind: 'receive' }).success).toBe(
      false,
    );
    expect(createTransactionRequestSchema.safeParse({ ...base, kind: 'send' }).success).toBe(true);
    expect(createTransactionRequestSchema.safeParse({ ...base, kind: 'swap' }).success).toBe(false);
    expect(
      createTransactionRequestSchema.safeParse({ ...base, kind: 'swap', toAssetId: OTHER }).success,
    ).toBe(true);
  });

  it('coerces list query strings', () => {
    expect(listTransactionsQuerySchema.parse({ limit: '5' })).toEqual({ limit: 5 });
    expect(listTransactionsQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(listTransactionsQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });

  it('keeps recipients and secrets out of stored transactions', () => {
    const tx = {
      id: 'tx_1',
      kind: 'send',
      state: 'draft',
      chainId: 'eip155:31337',
      assetId: USDC,
      amount: '5',
      toAssetId: null,
      quoteId: null,
      history: [{ state: 'draft', at: '2026-12-08T00:00:00.000Z' }],
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
      mock: true,
    };
    expect(transactionSchema.parse(tx)).toEqual(tx);
    expect(transactionSchema.safeParse({ ...tx, recipient: 'x' }).success).toBe(false);
  });

  it('states that MOOR operates no relayer', () => {
    expect(
      listRelayersResponseSchema.safeParse({ items: [], moorOperatesRelayers: true, mock: true })
        .success,
    ).toBe(false);
  });

  it('accepts error envelopes with unknown codes so old clients keep working', () => {
    expect(
      apiErrorEnvelopeSchema.parse({
        error: { code: 'SOMETHING_NEW', message: 'x', requestId: 'r1' },
      }).error.code,
    ).toBe('SOMETHING_NEW');
  });
});
