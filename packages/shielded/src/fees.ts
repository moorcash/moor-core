/** The pool's MOOR fee rates in basis points: Pool.MOOR_FEE_BPS (withdrawals) and Pool.DEPOSIT_FEE_BPS. */
export const WITHDRAW_FEE_BPS = 15n;
export const DEPOSIT_FEE_BPS = 15n;

const BPS = 10_000n;

/** bps of the amount entered, to the nearest base unit with an exact half rounded up, as the pool computes it. */
function feeAt(bps: bigint, entered: bigint): bigint {
  if (entered < 0n) throw new RangeError('the amount entered cannot be negative');
  return (entered * bps + BPS / 2n) / BPS;
}

/**
 * The MOOR fee on a withdrawal of the amount entered E (0.15%, fee included in E). The recipient receives E - fee.
 * The relayer fee and refund leave through the fee lane and pay no MOOR fee.
 */
export function moorFeeOf(entered: bigint): bigint {
  return feeAt(WITHDRAW_FEE_BPS, entered);
}

/**
 * The MOOR fee on a deposit of the amount entered E (0.15%, fee included in E), as Pool.depositFee(E). The sender
 * pays E and the new note holds E - fee.
 */
export function depositFeeOf(entered: bigint): bigint {
  return feeAt(DEPOSIT_FEE_BPS, entered);
}
