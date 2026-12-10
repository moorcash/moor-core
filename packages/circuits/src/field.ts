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

export function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % BLS12_381_R;
    b = (b * b) % BLS12_381_R;
  }
  return result;
}

export function invert(x: bigint): bigint {
  if (mod(x) === 0n) throw new RangeError('zero has no inverse');
  return pow(x, BLS12_381_R - 2n);
}

/** Square root in the field (Tonelli-Shanks, r - 1 = 2^32 * odd), or undefined when `x` is not a square. */
export function sqrt(x: bigint): bigint | undefined {
  const n = mod(x);
  if (n === 0n) return 0n;
  const half = (BLS12_381_R - 1n) / 2n;
  if (pow(n, half) !== 1n) return undefined;
  let s = 0n;
  let odd = BLS12_381_R - 1n;
  while ((odd & 1n) === 0n) {
    odd >>= 1n;
    s++;
  }
  let z = 2n;
  while (pow(z, half) === 1n) z++;
  let m = s;
  let c = pow(z, odd);
  let t = pow(n, odd);
  let root = pow(n, (odd + 1n) / 2n);
  while (t !== 1n) {
    let i = 0n;
    for (let probe = t; probe !== 1n; probe = (probe * probe) % BLS12_381_R) i++;
    const b = pow(c, 1n << (m - i - 1n));
    m = i;
    c = (b * b) % BLS12_381_R;
    t = (t * c) % BLS12_381_R;
    root = (root * b) % BLS12_381_R;
  }
  return root;
}
