import { NO_PROTECTION } from './market';

/**
 * Splitting a Private Swap's output across MOOR addresses (ADR-0030). Amounts are in base units of the token bought.
 * The addresses together take an exact amount; the minimum the swap accepts covers them, and whatever the router
 * returns above that stays in the sender's private balance.
 */

/**
 * The smallest output the swap accepts, from the router's quote and the price protection setting. With no
 * protection the pool still needs a positive minOut, so it is the total for every address entered, follow-ups
 * included, plus one base unit for a single address: ADR-0030 P3 refuses one recipient taking all of minOut, as its
 * amount would then be public. Provisional: ADR-0030 leaves how the app sets minOut to the app.
 */
export function minOutFor(
  quoteOut: bigint,
  slippage: number,
  toAddresses: bigint,
  addresses: number,
): bigint {
  if (slippage >= NO_PROTECTION) {
    if (toAddresses === 0n) return 1n;
    return addresses === 1 ? toAddresses + 1n : toAddresses;
  }
  const bps = BigInt(Math.round(slippage * 10_000));
  const min = (quoteOut * (10_000n - bps)) / 10_000n;
  return min > 0n ? min : 1n;
}

export type SplitRow = { address: string; amount: bigint };

export type SplitProblem =
  'no-address' | 'bad-address' | 'no-amount' | 'over-minimum' | 'lone-takes-all' | null;

/**
 * What stops a split from going ahead, the first problem in the order the form shows them, or null when it can.
 * A single address taking exactly the minimum would make its amount public (ADR-0030 P3), so that is refused too.
 */
export function splitProblem(
  rows: SplitRow[],
  minOut: bigint,
  isValid: (address: string) => boolean,
): SplitProblem {
  if (rows.length === 0 || rows.some((r) => !r.address.trim())) return 'no-address';
  if (rows.some((r) => !isValid(r.address))) return 'bad-address';
  if (rows.some((r) => r.amount <= 0n)) return 'no-amount';
  const total = rows.reduce((s, r) => s + r.amount, 0n);
  if (total > minOut) return 'over-minimum';
  if (rows.length === 1 && total === minOut) return 'lone-takes-all';
  return null;
}

/**
 * Native coin the relayers take over `transactions` transactions: each pays its relayer fee, with no MOOR fee on top
 * (ADR-0033 F1).
 */
export const swapRelayFees = (relayFee: number, transactions: number) => relayFee * transactions;
