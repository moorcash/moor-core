import { describe, expect, it } from 'vitest';

import { NO_PROTECTION } from '../src/lib/market';
import { minOutFor, splitProblem, swapRelayFees, type SplitRow } from '../src/lib/split';

const valid = (a: string) => a.startsWith('moort1');
const row = (address: string, amount: bigint): SplitRow => ({ address, amount });

describe('swap minimum', () => {
  it('takes the price protection off the quote, rounding down', () => {
    expect(minOutFor(10_000n, 0.005, 0n, 0)).toBe(9_950n);
    expect(minOutFor(999n, 0.01, 0n, 0)).toBe(989n);
  });

  it('never asks for less than one base unit', () => {
    expect(minOutFor(0n, 0.005, 0n, 0)).toBe(1n);
  });

  it('without protection, covers the addresses, plus one unit when there is only one', () => {
    expect(minOutFor(10_000n, NO_PROTECTION, 0n, 0)).toBe(1n);
    expect(minOutFor(10_000n, NO_PROTECTION, 400n, 1)).toBe(401n);
    expect(minOutFor(10_000n, NO_PROTECTION, 400n, 2)).toBe(400n);
  });
});

describe('split checks', () => {
  it('passes when the addresses fit under the minimum', () => {
    expect(splitProblem([row('moort1a', 300n), row('moort1b', 200n)], 900n, valid)).toBeNull();
  });

  it('reports the first problem in the order the form shows them', () => {
    expect(splitProblem([], 900n, valid)).toBe('no-address');
    expect(splitProblem([row(' ', 1n)], 900n, valid)).toBe('no-address');
    expect(splitProblem([row('0xabc', 1n)], 900n, valid)).toBe('bad-address');
    expect(splitProblem([row('moort1a', 0n)], 900n, valid)).toBe('no-amount');
    expect(splitProblem([row('moort1a', 500n), row('moort1b', 500n)], 900n, valid)).toBe(
      'over-minimum',
    );
  });

  it('refuses one address taking the whole minimum, whose amount would then be public', () => {
    expect(splitProblem([row('moort1a', 900n)], 900n, valid)).toBe('lone-takes-all');
    expect(splitProblem([row('moort1a', 450n), row('moort1b', 450n)], 900n, valid)).toBeNull();
  });
});

describe('swap relayer fees', () => {
  it('charges one relayer fee per transaction, with no MOOR fee on top (ADR-0033)', () => {
    expect(swapRelayFees(0.003, 1)).toBeCloseTo(0.003, 12);
    expect(swapRelayFees(0.003, 3)).toBeCloseTo(0.009, 12);
    expect(swapRelayFees(0, 4)).toBe(0);
  });
});
