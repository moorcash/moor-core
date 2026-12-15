import { describe, expect, it } from 'vitest';

import { isUserRejection } from '../src/lib/onchain';
import { fromUnits, toUnits } from '../src/lib/units';

describe('base units', () => {
  it('reads typed text into base units without floating point', () => {
    expect(toUnits('1.5', 6)).toBe(1_500_000n);
    expect(toUnits('0.1234567', 6)).toBe(123_456n);
    expect(toUnits('.5', 18)).toBe(500_000_000_000_000_000n);
    expect(toUnits('1e3', 6)).toBe(0n);
  });

  it('reads base units back as a display number', () => {
    expect(fromUnits(1_500_000n, 6)).toBe(1.5);
  });
});

describe('wallet errors', () => {
  it('tells a rejection apart from a failure', () => {
    expect(isUserRejection({ code: 4001 })).toBe(true);
    expect(isUserRejection(new Error('User rejected the request.'))).toBe(true);
    expect(isUserRejection(new Error('execution reverted'))).toBe(false);
  });
});
