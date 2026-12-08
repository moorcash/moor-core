import { describe, expect, it } from 'vitest';

import {
  AmountError,
  MAX_UINT256,
  amountSchema,
  amountToBigInt,
  divRound,
  formatUnits,
  parseUnits,
  toAmount,
} from '../src/index';

describe('amount strings', () => {
  it('round-trips bigint values', () => {
    expect(amountToBigInt(toAmount(123n))).toBe(123n);
    expect(toAmount(MAX_UINT256)).toBe(MAX_UINT256.toString());
  });

  it('rejects negatives, leading zeros, decimals and values above uint256', () => {
    for (const bad of ['-1', '01', '1.0', '1e18', '', ' 1', (MAX_UINT256 * 10n).toString()]) {
      expect(amountSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(() => toAmount(-1n)).toThrow(AmountError);
    expect(() => toAmount(MAX_UINT256 + 1n)).toThrow(AmountError);
  });
});

describe('divRound', () => {
  it.each([
    [5n, 2n, 'floor', 2n],
    [5n, 2n, 'ceil', 3n],
    [5n, 2n, 'half-up', 3n],
    [5n, 2n, 'half-even', 2n],
    [7n, 2n, 'half-even', 4n],
    [7n, 3n, 'half-even', 2n],
    [8n, 3n, 'half-even', 3n],
    [6n, 3n, 'exact', 2n],
    [0n, 7n, 'ceil', 0n],
  ] as const)('%s / %s with %s is %s', (numerator, denominator, rounding, expected) => {
    expect(divRound(numerator, denominator, rounding)).toBe(expected);
  });

  it('refuses inexact division in exact mode and bad inputs', () => {
    expect(() => divRound(5n, 2n, 'exact')).toThrow(AmountError);
    expect(() => divRound(1n, 0n, 'floor')).toThrow(AmountError);
    expect(() => divRound(-1n, 2n, 'floor')).toThrow(AmountError);
  });
});

describe('parseUnits', () => {
  it('parses plain decimals without floating point', () => {
    expect(parseUnits('1.5', 6)).toBe(1_500_000n);
    expect(parseUnits('0.000001', 6)).toBe(1n);
    expect(parseUnits('.5', 2)).toBe(50n);
    expect(parseUnits('7.', 2)).toBe(700n);
    expect(parseUnits('42', 0)).toBe(42n);
    expect(parseUnits('0.1', 18)).toBe(100_000_000_000_000_000n);
    expect(parseUnits('000.10', 2)).toBe(10n);
  });

  it('rejects excess precision unless a rounding mode is given', () => {
    expect(() => parseUnits('1.2345', 2)).toThrow(AmountError);
    expect(parseUnits('1.2345', 2, 'floor')).toBe(123n);
    expect(parseUnits('1.2345', 2, 'ceil')).toBe(124n);
    expect(parseUnits('1.235', 2, 'half-up')).toBe(124n);
    expect(parseUnits('1.225', 2, 'half-even')).toBe(122n);
    expect(parseUnits('1.235', 2, 'half-even')).toBe(124n);
    expect(parseUnits('0.0000001', 6, 'ceil')).toBe(1n);
    expect(parseUnits('0.0000001', 6, 'floor')).toBe(0n);
  });

  it('accepts trailing zeros beyond the precision without rounding', () => {
    expect(parseUnits('1.500000000', 2)).toBe(150n);
  });

  it('rejects anything that is not a plain non-negative decimal', () => {
    for (const bad of ['', '.', '-1', '+1', '1e3', '1,000', '0x10', 'abc', '1.2.3', 'NaN']) {
      expect(() => parseUnits(bad, 6), bad).toThrow(AmountError);
    }
  });

  it('rejects bad decimals and overflow', () => {
    expect(() => parseUnits('1', -1)).toThrow(AmountError);
    expect(() => parseUnits('1', 1.5)).toThrow(AmountError);
    expect(() => parseUnits('1', 37)).toThrow(AmountError);
    expect(() => parseUnits((MAX_UINT256 + 1n).toString(), 0)).toThrow(AmountError);
  });
});

describe('formatUnits', () => {
  it('formats exactly and trims trailing zeros', () => {
    expect(formatUnits(1_500_000n, 6)).toBe('1.5');
    expect(formatUnits(5n, 6)).toBe('0.000005');
    expect(formatUnits(0n, 18)).toBe('0');
    expect(formatUnits(1_000_000n, 6)).toBe('1');
    expect(formatUnits(42n, 0)).toBe('42');
    expect(formatUnits(MAX_UINT256, 18)).toBe(
      '115792089237316195423570985008687907853269984665640564039457.584007913129639935',
    );
  });

  it('rounds down by default when digits are cut, so balances are never overstated', () => {
    expect(formatUnits(1_999_999n, 6, { maxFractionDigits: 2 })).toBe('1.99');
    expect(formatUnits(1_999_999n, 6, { maxFractionDigits: 2, rounding: 'half-up' })).toBe('2');
    expect(formatUnits(1_005_000n, 6, { maxFractionDigits: 2, rounding: 'half-even' })).toBe('1');
    expect(formatUnits(1_015_000n, 6, { maxFractionDigits: 2, rounding: 'half-even' })).toBe(
      '1.02',
    );
    expect(formatUnits(1n, 6, { maxFractionDigits: 2 })).toBe('0');
    expect(formatUnits(1n, 6, { maxFractionDigits: 2, rounding: 'ceil' })).toBe('0.01');
    expect(formatUnits(123n, 2, { maxFractionDigits: 10 })).toBe('1.23');
  });

  it('round-trips with parseUnits', () => {
    for (const text of ['0', '1', '0.000001', '123.456789', '1000000']) {
      expect(formatUnits(parseUnits(text, 6), 6)).toBe(text);
    }
  });

  it('rejects negative values', () => {
    expect(() => formatUnits(-1n, 6)).toThrow(AmountError);
  });
});
