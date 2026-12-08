import { z } from 'zod';

/**
 * Token amounts travel as decimal strings of base units (wei-style integers) so they survive JSON and never pass
 * through floating point. Amounts are never negative; direction comes from the transaction kind.
 */
export const amountSchema = z
  .string()
  .max(78, 'Amount is larger than any 256-bit value')
  .regex(/^(0|[1-9]\d*)$/, 'Expected a non-negative integer in base units, as a decimal string');

export type Amount = z.infer<typeof amountSchema>;

/** Largest value an EVM uint256 can hold; amounts above it cannot exist onchain. */
export const MAX_UINT256 = 2n ** 256n - 1n;

export const MAX_DECIMALS = 36;

/**
 * How to drop digits that do not fit. "exact" refuses to lose precision. Amounts are non-negative, so "floor" and
 * "ceil" are the same as rounding toward and away from zero.
 */
export type Rounding = 'exact' | 'floor' | 'ceil' | 'half-up' | 'half-even';

export class AmountError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = 'AmountError';
  }
}

export function toAmount(value: bigint): Amount {
  if (value < 0n) {
    throw new AmountError('Amounts cannot be negative');
  }
  if (value > MAX_UINT256) {
    throw new AmountError('Amount does not fit in 256 bits');
  }
  return value.toString();
}

export function amountToBigInt(value: Amount): bigint {
  return BigInt(amountSchema.parse(value));
}

/** Integer division of a non-negative numerator by a positive denominator, rounded as asked. */
export function divRound(numerator: bigint, denominator: bigint, rounding: Rounding): bigint {
  if (numerator < 0n || denominator <= 0n) {
    throw new AmountError('divRound expects a non-negative numerator and a positive denominator');
  }
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) {
    return quotient;
  }
  switch (rounding) {
    case 'exact':
      throw new AmountError('The result is not a whole number of base units');
    case 'floor':
      return quotient;
    case 'ceil':
      return quotient + 1n;
    case 'half-up':
      return remainder * 2n >= denominator ? quotient + 1n : quotient;
    case 'half-even': {
      const twice = remainder * 2n;
      if (twice === denominator) {
        return quotient % 2n === 0n ? quotient : quotient + 1n;
      }
      return twice > denominator ? quotient + 1n : quotient;
    }
  }
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS) {
    throw new AmountError(`Decimals must be an integer from 0 to ${MAX_DECIMALS}`);
  }
}

const DECIMAL_INPUT = /^(\d+)(?:\.(\d*))?$|^\.(\d+)$/;

/**
 * Parses a human decimal such as "1.5" into base units. Extra fraction digits are rejected unless a rounding mode
 * says how to drop them. No exponents, signs or thousands separators: a UI should normalise input first.
 */
export function parseUnits(input: string, decimals: number, rounding: Rounding = 'exact'): bigint {
  assertDecimals(decimals);
  const match = DECIMAL_INPUT.exec(input.trim());
  if (!match) {
    throw new AmountError(`Not a plain non-negative decimal: "${input}"`);
  }
  const whole = match[1] ?? '0';
  const fraction = match[2] ?? match[3] ?? '';
  const scale = 10n ** BigInt(fraction.length);
  const exact = BigInt(whole) * scale + BigInt(fraction || '0');
  const value = divRound(exact * 10n ** BigInt(decimals), scale, rounding);
  if (value > MAX_UINT256) {
    throw new AmountError('Amount does not fit in 256 bits');
  }
  return value;
}

export interface FormatUnitsOptions {
  /** Fraction digits to keep. Defaults to all of them; trailing zeros are always trimmed. */
  maxFractionDigits?: number;
  /** How to drop digits beyond maxFractionDigits. Defaults to "floor" so a display never overstates a balance. */
  rounding?: Exclude<Rounding, 'exact'>;
}

/** Formats base units for display, e.g. 1500000 with 6 decimals becomes "1.5". */
export function formatUnits(
  value: bigint,
  decimals: number,
  options: FormatUnitsOptions = {},
): string {
  assertDecimals(decimals);
  if (value < 0n) {
    throw new AmountError('Amounts cannot be negative');
  }
  const keep = Math.min(options.maxFractionDigits ?? decimals, decimals);
  if (!Number.isInteger(keep) || keep < 0) {
    throw new AmountError('maxFractionDigits must be a non-negative integer');
  }
  const scaled = divRound(value, 10n ** BigInt(decimals - keep), options.rounding ?? 'floor');
  const digits = scaled.toString().padStart(keep + 1, '0');
  const whole = digits.slice(0, digits.length - keep);
  const fraction = digits.slice(digits.length - keep).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}
