import { describe, expect, it } from 'vitest';

import {
  FEE_RATES,
  FEE_ROUNDING,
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

function withdrawQuote(overrides: Partial<FeeQuote> = {}): FeeQuote {
  return {
    id: 'q1',
    kind: 'withdraw',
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
    protocolFee: protocolFeeCharge('withdraw', USDC, 1_000_000n),
    expiresAt: '2026-12-08T00:00:00.000Z',
    mock: true,
    ...overrides,
  };
}

describe('fee rates', () => {
  it('keeps the confirmed rates', () => {
    expect(FEE_RATES).toEqual({ send: 0, swap: 20, receive: 0, deposit: 15, withdraw: 15 });
    expect(formatBps(FEE_RATES.swap)).toBe('0.20%');
    expect(formatBps(FEE_RATES.deposit)).toBe('0.15%');
    expect(formatBps(FEE_RATES.send)).toBe('0.00%');
  });

  it('computes fees with exact integer math', () => {
    expect(computeProtocolFee('send', 1_000_000n)).toBe(0n);
    expect(computeProtocolFee('swap', 1_000_000n)).toBe(2_000n);
    expect(computeProtocolFee('deposit', 1_000_000n)).toBe(1_500n);
    expect(computeProtocolFee('withdraw', 1_000_000n)).toBe(1_500n);
    expect(computeProtocolFee('send', 10n ** 30n)).toBe(0n);
    expect(computeProtocolFee('receive', 10n ** 30n)).toBe(0n);
    // 10^30 * 20 / 10^4 is exact and far outside the safe integer range of a JS number.
    expect(computeProtocolFee('swap', 10n ** 30n)).toBe(2n * 10n ** 27n);
  });

  it('rounds to the nearest base unit with an exact half up, as the pool contract does', () => {
    expect(FEE_ROUNDING).toBe('half-up');
    const onChain = (amount: bigint, bps: bigint) => (amount * bps + 5_000n) / 10_000n;
    for (const amount of [0n, 1n, 333n, 334n, 999n, 1_000n, 3_000n, 2_499n, 2_500n, 123_456_789n]) {
      expect(computeProtocolFee('deposit', amount)).toBe(onChain(amount, 15n));
      expect(computeProtocolFee('withdraw', amount)).toBe(onChain(amount, 15n));
      expect(computeProtocolFee('swap', amount)).toBe(onChain(amount, 20n));
    }
    expect(computeProtocolFee('deposit', 333n)).toBe(0n); // 0.4995
    expect(computeProtocolFee('deposit', 334n)).toBe(1n); // 0.501
    expect(computeProtocolFee('deposit', 1_000n)).toBe(2n); // 1.5, half up
    expect(computeProtocolFee('swap', 250n)).toBe(1n); // 0.5, half up
    expect(computeProtocolFee('swap', 249n)).toBe(0n);
    expect(computeProtocolFee('deposit', 1_000n, 'floor')).toBe(1n);
    expect(() => computeProtocolFee('deposit', -1n)).toThrow(RangeError);
  });
});

describe('fee collection', () => {
  it('marks deposit and withdraw fees as taken by the pool and swap collection as not available', () => {
    expect(protocolFeeCollection('deposit')).toEqual({
      collection: 'pool',
      collectionBlockedBy: null,
    });
    expect(protocolFeeCollection('withdraw')).toEqual({
      collection: 'pool',
      collectionBlockedBy: null,
    });
    expect(protocolFeeCollection('swap')).toEqual({
      collection: 'not-available',
      collectionBlockedBy: 'F-15',
    });
    expect(protocolFeeCollection('send')).toEqual({
      collection: 'not-applicable',
      collectionBlockedBy: null,
    });
  });

  it('builds a protocol fee charge that carries rate, rounding and collection status', () => {
    expect(protocolFeeCharge('withdraw', USDC, 1_000_000n)).toEqual({
      kind: 'protocolFee',
      assetId: USDC,
      amount: '1500',
      bps: 15,
      rounding: 'half-up',
      collection: 'pool',
      collectionBlockedBy: null,
    });
    expect(protocolFeeCharge('send', USDC, 1_000_000n)).toMatchObject({ amount: '0', bps: 0 });
  });
});

describe('fee quote', () => {
  it('accepts a quote with three separate charges', () => {
    const quote = feeQuoteSchema.parse(withdrawQuote());
    expect(quote.networkGas.paidBy).toBe('user');
    expect(quote.protocolFee.collection).toBe('pool');
  });

  it('has no merged total and rejects one', () => {
    expect(feeQuoteSchema.safeParse({ ...withdrawQuote(), total: '1' }).success).toBe(false);
  });

  it('never lets MOOR sponsor gas or take relayer revenue', () => {
    const quote = withdrawQuote();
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
    const quote = withdrawQuote();
    expect(
      feeQuoteSchema.safeParse({ ...quote, protocolFee: { ...quote.protocolFee, bps: 10 } })
        .success,
    ).toBe(false);
    expect(
      feeQuoteSchema.safeParse({
        ...quote,
        protocolFee: { ...quote.protocolFee, collection: 'not-applicable' },
      }).success,
    ).toBe(false);
  });

  it('rejects a protocol fee in another asset, of the wrong amount or with the wrong blocker', () => {
    const quote = withdrawQuote();
    const withFee = (patch: Partial<FeeQuote['protocolFee']>) =>
      feeQuoteSchema.safeParse({ ...quote, protocolFee: { ...quote.protocolFee, ...patch } })
        .success;
    expect(withFee({})).toBe(true);
    expect(withFee({ assetId: OTHER })).toBe(false);
    expect(withFee({ amount: '0' })).toBe(false);
    expect(withFee({ amount: '1501' })).toBe(false);
    expect(withFee({ amount: '1499' })).toBe(false);
    expect(withFee({ rounding: 'floor' as never })).toBe(false);
    expect(withFee({ collectionBlockedBy: 'F-15' })).toBe(false);
    expect(withFee({ collection: 'not-available' })).toBe(false);
  });

  it('requires toAssetId for swaps only', () => {
    const swap = withdrawQuote({
      kind: 'swap',
      toAssetId: OTHER,
      protocolFee: protocolFeeCharge('swap', USDC, 1_000_000n),
    });
    expect(feeQuoteSchema.safeParse(swap).success).toBe(true);
    expect(feeQuoteSchema.safeParse({ ...swap, toAssetId: null }).success).toBe(false);
    expect(feeQuoteSchema.safeParse(withdrawQuote({ toAssetId: OTHER })).success).toBe(false);
  });
});
