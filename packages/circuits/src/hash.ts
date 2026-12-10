import { BLS12_381_R, assertFieldElement } from './field';
import { poseidon2Permutation } from './poseidon2';

/** Tags are below 2^248 by construction (at most 31 ASCII bytes), which leaves room for the length above them. */
const TAG_BOUND = 1n << 248n;
export const MAX_SPONGE_INPUTS = 63;

/**
 * Domain tag: the ASCII label read as a big-endian integer (hash-and-tree.md 5.2). A label longer than 31 bytes,
 * empty, or starting with NUL is rejected rather than truncated, so two labels can never share a tag.
 */
export function tag(label: string): bigint {
  if (!/^[\x20-\x7e]{1,31}$/.test(label)) {
    throw new RangeError(
      `tag label must be 1 to 31 printable ASCII characters: ${JSON.stringify(label)}`,
    );
  }
  let value = 0n;
  for (const ch of label) value = (value << 8n) | BigInt(ch.charCodeAt(0));
  return value;
}

function assertTag(t: bigint): void {
  if (t <= 0n || t >= TAG_BOUND) throw new RangeError('tag must be in [1, 2^248)');
}

/**
 * 2-to-1 compression for Merkle nodes: one permutation of [tag, left, right], output cell 1. The tag sits in the
 * capacity cell (hash-and-tree.md 5.2), so a node of one level cannot pass as a node of another.
 */
export function compress(domainTag: bigint, left: bigint, right: bigint): bigint {
  assertTag(domainTag);
  return poseidon2Permutation([
    domainTag,
    assertFieldElement(left, 'left'),
    assertFieldElement(right, 'right'),
  ])[1]!;
}

/**
 * Capacity value for the fixed-length sponge: tag + n * 2^248. Tags are below 2^248 and n is at most 63, so the
 * value stays below r (63 * 2^248 < 2^254 < r) and each (tag, n) pair maps to a distinct capacity.
 */
export function spongeCapacity(domainTag: bigint, length: number): bigint {
  assertTag(domainTag);
  if (!Number.isInteger(length) || length < 1 || length > MAX_SPONGE_INPUTS) {
    throw new RangeError(`sponge input length must be 1 to ${MAX_SPONGE_INPUTS}`);
  }
  return domainTag + BigInt(length) * TAG_BOUND;
}

/**
 * Fixed-length sponge over the same t = 3 permutation, rate 2, output cell 1. Odd-length input is padded with one
 * zero; that cannot collide with the even-length input that ends in zero because the length is in the capacity.
 */
export function hash(domainTag: bigint, inputs: readonly bigint[]): bigint {
  let state = [spongeCapacity(domainTag, inputs.length), 0n, 0n];
  const padded = inputs.length % 2 === 0 ? inputs : [...inputs, 0n];
  for (let i = 0; i < padded.length; i += 2) {
    const a = assertFieldElement(padded[i]!, `inputs[${i}]`);
    const b = assertFieldElement(padded[i + 1]!, `inputs[${i + 1}]`);
    state = poseidon2Permutation([
      state[0]!,
      (state[1]! + a) % BLS12_381_R,
      (state[2]! + b) % BLS12_381_R,
    ]);
  }
  return state[1]!;
}
