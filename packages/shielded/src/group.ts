import { bigIntToBytesBE, bytesToBigIntLE } from '@moor/circuits';
import { RistrettoPoint, ed25519, hashToRistretto255 } from '@noble/curves/ed25519';

import { concatBytes } from './bytes';
import type { ChainRef } from './chain';

/**
 * The off-circuit group E of note encryption: ristretto255 (RFC 9496), prime order, so no cofactor or small-subgroup
 * checks (proposal T3, key-hierarchy.md 4.2). Its scalars never enter the circuit.
 */
export type GroupElement = InstanceType<typeof RistrettoPoint>;

export const GROUP_ORDER = ed25519.CURVE.n;
export const GROUP_ELEMENT_BYTES = 32;
export const DIVERSIFIED_BASE_DST = 'MOOR/v1/gd';

/** A uniform 512-bit string reduced to a nonzero scalar; the wide input keeps the bias below 2^-250. */
export function nonzeroScalar(wide: Uint8Array): bigint {
  if (wide.length !== 64) throw new RangeError('a scalar is reduced from 64 bytes');
  return (bytesToBigIntLE(wide) % (GROUP_ORDER - 1n)) + 1n;
}

/**
 * g_d = hash_to_group("MOOR/v1/gd", chain_family || chain_id (32 B BE) || d), RFC 9380 hash_to_ristretto255 with the
 * label as DST (key-hierarchy.md 4.2). The chain is in the input, so an address for one chain is useless on another.
 */
export function diversifiedBase(chain: ChainRef, diversifier: Uint8Array): GroupElement {
  return hashToRistretto255(
    concatBytes(Uint8Array.of(chain.chainFamily), bigIntToBytesBE(chain.chainId, 32), diversifier),
    { DST: DIVERSIFIED_BASE_DST },
  );
}

/** Canonical decoding; undefined for a non-canonical string or the identity, which no honest key or epk can be. */
export function decodeGroupElement(bytes: Uint8Array): GroupElement | undefined {
  if (bytes.length !== GROUP_ELEMENT_BYTES) return undefined;
  try {
    const point = RistrettoPoint.fromHex(bytes);
    return point.equals(RistrettoPoint.ZERO) ? undefined : point;
  } catch {
    return undefined;
  }
}
