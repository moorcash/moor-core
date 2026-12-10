import { sha256 } from '@noble/hashes/sha2';

import { BLS12_381_R, invert, mod, sqrt } from './field';

/**
 * Jubjub, the twisted Edwards curve -u^2 + v^2 = 1 + d u^2 v^2 over the BLS12-381 scalar field (the standard Jubjub
 * parameters). It is the embedded curve for spend authority (ADR-0022 D2): the circuit computes A = [ask]B.
 */
export const JUBJUB_D = mod(-10240n * invert(10241n));

/** Order of the prime subgroup, r_J. The full group has order 8 * r_J. */
export const JUBJUB_ORDER =
  6554484396890773809930967563523245729705921265872317281365359162392183254199n;

export interface JubjubPoint {
  u: bigint;
  v: bigint;
}

export const JUBJUB_IDENTITY: JubjubPoint = { u: 0n, v: 1n };

export function isOnJubjub({ u, v }: JubjubPoint): boolean {
  const u2 = mod(u * u);
  const v2 = mod(v * v);
  return mod(-u2 + v2) === mod(1n + JUBJUB_D * u2 * v2);
}

/**
 * Complete addition (a = -1 is a square and d is not, so no input pair is exceptional). The circuit's
 * JubjubAdd uses the same formulas, which is why its fixed-base table may contain the identity.
 */
export function jubjubAdd(p: JubjubPoint, q: JubjubPoint): JubjubPoint {
  const t = mod(JUBJUB_D * p.u * q.u * p.v * q.v);
  return {
    u: mod((p.u * q.v + p.v * q.u) * invert(1n + t)),
    v: mod((p.v * q.v + p.u * q.u) * invert(1n - t)),
  };
}

export function jubjubMul(scalar: bigint, point: JubjubPoint): JubjubPoint {
  if (scalar < 0n) throw new RangeError('scalar must be non-negative');
  let result = JUBJUB_IDENTITY;
  let addend = point;
  for (let k = scalar; k > 0n; k >>= 1n) {
    if (k & 1n) result = jubjubAdd(result, addend);
    addend = jubjubAdd(addend, addend);
  }
  return result;
}

export function jubjubEquals(p: JubjubPoint, q: JubjubPoint): boolean {
  return p.u === q.u && p.v === q.v;
}

export const SPEND_AUTH_GENERATOR_LABEL = 'MOOR/v1/spend-auth-generator';

/**
 * Hash-and-increment, so B is fixed by a public label rather than picked by anyone: for counter = 0, 1, ...
 * v = SHA-256(label || counter) mod q, solve the curve equation for u (the even root), clear the cofactor with
 * [8] and keep the first result that is not the identity. The result is fixed below and checked by a test.
 */
export function deriveSpendAuthGenerator(): JubjubPoint {
  const label = new TextEncoder().encode(SPEND_AUTH_GENERATOR_LABEL);
  for (let counter = 0; counter < 256; counter++) {
    const digest = sha256(new Uint8Array([...label, counter]));
    const v = mod(digest.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n));
    const v2 = mod(v * v);
    const uSquared = mod((v2 - 1n) * invert(JUBJUB_D * v2 + 1n));
    const root = sqrt(uSquared);
    if (root === undefined) continue;
    const u = root % 2n === 0n ? root : BLS12_381_R - root;
    const point = jubjubMul(8n, { u, v });
    if (!jubjubEquals(point, JUBJUB_IDENTITY)) return point;
  }
  throw new Error('no generator found in 256 attempts');
}

/** B, the spend authorization base point. Hardcoded in circuits/jubjub.circom as well. */
export const SPEND_AUTH_GENERATOR: JubjubPoint = {
  u: 46596311167088379451049055571668054010221541022645974356409661055883140137490n,
  v: 7440695724243675087245455470238967813300890920959538542778787548473397260288n,
};

/** The spend validating key A = [ask]B that the circuit recomputes from `ask`. */
export function spendValidatingKey(ask: bigint): JubjubPoint {
  if (ask <= 0n || ask >= JUBJUB_ORDER) throw new RangeError('ask must be in [1, r_J)');
  return jubjubMul(ask, SPEND_AUTH_GENERATOR);
}
