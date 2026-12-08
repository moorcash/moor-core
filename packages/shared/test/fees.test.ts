import { describe, expect, it } from 'vitest';

import {
  FEE_RATES,
  PROVISIONAL_FEE_ROUNDING,
  computeProtocolFee,
  feeQuoteSchema,
  formatBps,
  protocolFeeCharge,
  protocolFeeCollection,
} from '../src/index';
import type { FeeQuote } from '../src/index';

const USDC = 'eip155:31337/erc20:0x00000000000000000000000000000000000000aa';
const OTHER = 'eip155:31337/erc20:0x00000000000000000000000000000000000000bb';
const ETH = 'eip155:31337/native';

function sendQuote(overrides: Partial<FeeQuote> = {}): FeeQuote {
  return {
    id: 'q1',
    kind: 'send',
    chainId: 'eip155:31337',
    assetId: USDC,
    amount: '1000000',
    toAssetId: null,
    networkGas: {
      kind: 'networkGas',
      assetId: ETH,
      amount: '21000000000000',
      gasUnits: '21000',
      gasPrice: '1000000000',
      estimate: true,
      paidBy: 'user',
      sponsoredByMoor: false,
    },
    relayerServiceFee: null,
    protocolFee: protocolFeeCharge('send', USDC, 1_000_000n),
    expiresAt: '2026-12-08T00:00:00.000Z',
    mock: true,
    ...overrides,
  };
}

describe('fee rates', () => {
  it('keeps the confirmed rates', () => {
    expect(FEE_RATES).toEqual({ send: 10, swap: 20, receive: 0, deposit: 0, withdraw: 0 });
    expect(formatBps(FEE_RATES.swap)).toBe('0.20%');
    expect(formatBps(FEE_RATES.send)).toBe('0.10%');
  });

  it('computes fees with exact integer math', () => {
    expect(computeProtocolFee('send', 1_000_000n)).toBe(1_000n);
    expect(computeProtocolFee('swap', 1_000_000n)).toBe(2_000n);
    expect(computeProtocolFee('deposit', 1_000_000n)).toBe(0n);
    expect(computeProtocolFee('withdraw', 10n ** 30n)).toBe(0n);
    expect(computeProtocolFee('receive', 10n ** 30n)).toBe(0n);
    // 10^30 * 20 / 10^4 is exact and far outside the safe integer range of a JS number.
    expect(computeProtocolFee('swap', 10n ** 30n)).toBe(2n * 10n ** 27n);
  });

  it('rounds small fees down while rounding is provisional (F-05, EX-4)', () => {
    expect(PROVISIONAL_FEE_ROUNDING).toBe('floor');
    expect(computeProtocolFee('send', 999n)).toBe(0n);
    expect(computeProtocolFee('send', 1_000n)).toBe(1n);
    expect(computeProtocolFee('send', 1_999n)).toBe(1n);
    expect(computeProtocolFee('swap', 499n)).toBe(0n);
    expect(computeProtocolFee('swap', 500n)).toBe(1n);
    expect(computeProtocolFee('send', 1_999n, 'ceil')).toBe(2n);
    expect(() => computeProtocolFee('send', -1n)).toThrow(RangeError);
  });
});

describe('fee collection', () => {
  it('marks Private Send collection not available under ADR-0011', () => {
    expect(protocolFeeCollection('send')).toEqual({
      collection: 'not-available',
      collectionBlockedBy: 'ADR-0011',
    });
    expect(protocolFeeCollection('swap')).toEqual({
      collection: 'not-available',
      collectionBlockedBy: 'F-15',
    });
    expect(protocolFeeCollection('deposit').collection).toBe('not-applicable');
  });

  it('builds a protocol fee charge that carries rate, rounding and collection status', () => {
    expect(protocolFeeCharge('send', USDC, 1_000_000n)).toEqual({
      kind: 'protocolFee',
      assetId: USDC,
      amount: '1000',
      bps: 10,
      rounding: 'provisional-floor',
      collection: 'not-available',
      collectionBlockedBy: 'ADR-0011',
    });
  });
});

describe('fee quote', () => {
  it('accepts a quote with three separate charges', () => {
    const quote = feeQuoteSchema.parse(sendQuote());
    expect(quote.networkGas.paidBy).toBe('user');
    expect(quote.protocolFee.collection).toBe('not-available');
  });

  it('has no merged total and rejects one', () => {
    expect(feeQuoteSchema.safeParse({ ...sendQuote(), total: '1' }).success).toBe(false);
  });

  it('never lets MOOR sponsor gas or take relayer revenue', () => {
    const quote = sendQuote();
    expect(
      feeQuoteSchema.safeParse({
        ...quote,
        networkGas: { ...quote.networkGas, sponsoredByMoor: true },
      }).success,
    ).toBe(false);
    const relayerFee = {
      kind: 'relayerServiceFee',
      relayerId: 'r1',
      assetId: USDC,
      amount: '5',
      paidTo: 'independentRelayer',
      moorRevenue: false,
      payment: 'not-available',
    } as const;
    expect(feeQuoteSchema.safeParse({ ...quote, relayerServiceFee: relayerFee }).success).toBe(
      true,
    );
    expect(
      feeQuoteSchema.safeParse({
        ...quote,
        relayerServiceFee: { ...relayerFee, moorRevenue: true },
      }).success,
    ).toBe(false);
  });

  it('rejects a rate or collection status that does not match the kind', () => {
    const quote = sendQuote();
    expect(
      feeQuoteSchema.safeParse({ ...quote, protocolFee: { ...quote.protocolFee, bps: 5 } }).success,
    ).toBe(false);
    expect(
      feeQuoteSchema.safeParse({
        ...quote,
        protocolFee: { ...quote.protocolFee, collection: 'not-applicable' },
      }).success,
    ).toBe(false);
  });

  it('rejects a protocol fee in another asset, of the wrong amount or with the wrong blocker', () => {
    const quote = sendQuote();
    const withFee = (patch: Partial<FeeQuote['protocolFee']>) =>
      feeQuoteSchema.safeParse({ ...quote, protocolFee: { ...quote.protocolFee, ...patch } })
        .success;
    expect(withFee({})).toBe(true);
    expect(withFee({ assetId: OTHER })).toBe(false);
    expect(withFee({ amount: '0' })).toBe(false);
    expect(withFee({ amount: '1001' })).toBe(false);
    expect(withFee({ collectionBlockedBy: 'F-15' })).toBe(false);
    expect(withFee({ collectionBlockedBy: null })).toBe(false);
  });

  it('requires toAssetId for swaps only', () => {
    const swap = sendQuote({
      kind: 'swap',
      toAssetId: OTHER,
      protocolFee: protocolFeeCharge('swap', USDC, 1_000_000n),
    });
    expect(feeQuoteSchema.safeParse(swap).success).toBe(true);
    expect(feeQuoteSchema.safeParse({ ...swap, toAssetId: null }).success).toBe(false);
    expect(feeQuoteSchema.safeParse(sendQuote({ toAssetId: OTHER })).success).toBe(false);
  });
});
