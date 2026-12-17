import { z } from 'zod';

import { amountSchema, divRound, toAmount } from './amount';
import type { Rounding } from './amount';
import { assetIdSchema } from './asset';
import type { AssetId } from './asset';
import { chainIdSchema } from './chain';
import type { TransactionKind } from './transactions';
import { transactionKindSchema } from './transactions';

/**
 * MOOR protocol fee rates in basis points (master spec, "Confirmed fee schedule"). These are fixed product
 * decisions and change only through a new recorded ruling in the documentation repository.
 * "send" is Private Send / Transfer, which is free. Deposit and withdraw match the pool contract's rates.
 */
export const FEE_RATES = {
  send: 0,
  swap: 20,
  receive: 0,
  deposit: 15,
  withdraw: 15,
} as const satisfies Record<TransactionKind, number>;

export const BPS_DENOMINATOR = 10_000n;

/**
 * The pool contract's rule: the fee is taken on the amount entered (fee included) and rounded to the nearest base
 * unit, an exact half up, i.e. (amount * bps + 5 000) / 10 000. Quotes must use it so they match what settles.
 */
export const FEE_ROUNDING = 'half-up' as const satisfies Rounding;

/** Exact integer fee: amount * bps / 10 000, rounded as given. No floating point anywhere. */
export function computeProtocolFee(
  kind: TransactionKind,
  amount: bigint,
  rounding: Rounding = FEE_ROUNDING,
): bigint {
  if (amount < 0n) {
    throw new RangeError('Amounts cannot be negative');
  }
  return divRound(amount * BigInt(FEE_RATES[kind]), BPS_DENOMINATOR, rounding);
}

export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

/**
 * Whether MOOR can collect the protocol fee it computes. Calculation and collection are separate (ADR-0011).
 * Deposit and withdraw fees are taken by the pool contract in the same transaction ("pool"). Swap collection waits
 * on its own decision (F-15). Zero-rate kinds, Private Send among them, have nothing to collect.
 */
export const feeCollectionSchema = z.enum(['not-applicable', 'not-available', 'pool']);
export type FeeCollection = z.infer<typeof feeCollectionSchema>;

export const feeCollectionBlockerSchema = z.enum(['F-15']);
export type FeeCollectionBlocker = z.infer<typeof feeCollectionBlockerSchema>;

export function protocolFeeCollection(kind: TransactionKind): {
  collection: FeeCollection;
  collectionBlockedBy: FeeCollectionBlocker | null;
} {
  if (FEE_RATES[kind] === 0) {
    return { collection: 'not-applicable', collectionBlockedBy: null };
  }
  if (kind === 'swap') {
    return { collection: 'not-available', collectionBlockedBy: 'F-15' };
  }
  return { collection: 'pool', collectionBlockedBy: null };
}

/**
 * The three charge kinds. They are always separate lines and never merged into one total (ADR-0006):
 * - networkGas: paid by the user to the chain. MOOR never pays, sponsors or refunds it.
 * - relayerServiceFee: optional, paid to an independent relayer the user picked. Never MOOR revenue; MOOR runs
 *   no relayer.
 * - protocolFee: MOOR revenue at the fixed rate for the transaction kind.
 */
export const chargeKindSchema = z.enum(['networkGas', 'relayerServiceFee', 'protocolFee']);
export type ChargeKind = z.infer<typeof chargeKindSchema>;

export const networkGasChargeSchema = z.strictObject({
  kind: z.literal('networkGas'),
  /** In the chain's native asset. */
  assetId: assetIdSchema,
  amount: amountSchema,
  /** Gas is an estimate until the chain settles it. */
  gasUnits: amountSchema,
  /** Per gas unit, in the native asset's base units. */
  gasPrice: amountSchema,
  estimate: z.literal(true),
  paidBy: z.literal('user'),
  sponsoredByMoor: z.literal(false),
});
export type NetworkGasCharge = z.infer<typeof networkGasChargeSchema>;

export const relayerServiceFeeChargeSchema = z.strictObject({
  kind: z.literal('relayerServiceFee'),
  relayerId: z.string().min(1).max(64),
  assetId: assetIdSchema,
  amount: amountSchema,
  paidTo: z.literal('independentRelayer'),
  moorRevenue: z.literal(false),
  /** No relayer payment mechanism is approved yet (ADR-0006), so the fee is shown but cannot be paid through MOOR. */
  payment: z.literal('not-available'),
});
export type RelayerServiceFeeCharge = z.infer<typeof relayerServiceFeeChargeSchema>;

export const protocolFeeChargeSchema = z.strictObject({
  kind: z.literal('protocolFee'),
  assetId: assetIdSchema,
  amount: amountSchema,
  bps: z.number().int().min(0).max(10_000),
  rounding: z.literal(FEE_ROUNDING),
  collection: feeCollectionSchema,
  collectionBlockedBy: feeCollectionBlockerSchema.nullable(),
});
export type ProtocolFeeCharge = z.infer<typeof protocolFeeChargeSchema>;

export function protocolFeeCharge(
  kind: TransactionKind,
  assetId: AssetId,
  amount: bigint,
): ProtocolFeeCharge {
  return {
    kind: 'protocolFee',
    assetId,
    amount: toAmount(computeProtocolFee(kind, amount)),
    bps: FEE_RATES[kind],
    rounding: FEE_ROUNDING,
    ...protocolFeeCollection(kind),
  };
}

/** A quote has no "total" field on purpose: the three charges are in different assets and go to different parties. */
export const feeQuoteSchema = z
  .strictObject({
    id: z.string().min(1).max(64),
    kind: transactionKindSchema,
    chainId: chainIdSchema,
    assetId: assetIdSchema,
    amount: amountSchema,
    /** Swaps only: the asset the user would receive. No output amount is quoted; swap pricing is not built. */
    toAssetId: assetIdSchema.nullable(),
    networkGas: networkGasChargeSchema,
    relayerServiceFee: relayerServiceFeeChargeSchema.nullable(),
    protocolFee: protocolFeeChargeSchema,
    expiresAt: z.iso.datetime(),
    /** True while gas and prices are generated test data. */
    mock: z.boolean(),
  })
  .refine((quote) => quote.protocolFee.bps === FEE_RATES[quote.kind], {
    message: 'Protocol fee rate does not match the fixed rate for this kind',
    path: ['protocolFee', 'bps'],
  })
  .refine((quote) => (quote.kind === 'swap') === (quote.toAssetId !== null), {
    message: 'toAssetId is required for swaps and not allowed otherwise',
    path: ['toAssetId'],
  })
  .refine((quote) => quote.protocolFee.assetId === quote.assetId, {
    message: 'Protocol fee must be charged in the asset being moved',
    path: ['protocolFee', 'assetId'],
  })
  .refine(
    (quote) =>
      quote.protocolFee.amount === toAmount(computeProtocolFee(quote.kind, BigInt(quote.amount))),
    {
      message: 'Protocol fee amount does not match the fixed rate for this kind and amount',
      path: ['protocolFee', 'amount'],
    },
  )
  .refine(
    (quote) => {
      const expected = protocolFeeCollection(quote.kind);
      return (
        quote.protocolFee.collection === expected.collection &&
        quote.protocolFee.collectionBlockedBy === expected.collectionBlockedBy
      );
    },
    { message: 'Protocol fee collection status is wrong for this kind', path: ['protocolFee'] },
  );
export type FeeQuote = z.infer<typeof feeQuoteSchema>;
