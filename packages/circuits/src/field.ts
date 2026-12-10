/** Order r of the BLS12-381 scalar field, the field every circuit and hash in this package works over. */
export const BLS12_381_R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;

export function isFieldElement(x: bigint): boolean {
  return x >= 0n && x < BLS12_381_R;
}

/**
 * Rejects anything outside [0, r) instead of reducing it: if `x` and `x + r` were both accepted, one note could
 * produce two encodings (hash-and-tree.md 5.5).
 */
export function assertFieldElement(x: bigint, name = 'value'): bigint {
  if (!isFieldElement(x)) {
    throw new RangeError(`${name} is not a BLS12-381 scalar field element (must be in [0, r))`);
  }
  return x;
}

export function mod(x: bigint): bigint {
  const m = x % BLS12_381_R;
  return m < 0n ? m + BLS12_381_R : m;
}

export function pow5(x: bigint): bigint {
  const x2 = (x * x) % BLS12_381_R;
  const x4 = (x2 * x2) % BLS12_381_R;
  return (x4 * x) % BLS12_381_R;
}
