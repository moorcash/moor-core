import { blake2b } from '@noble/hashes/blake2';

import { concatBytes } from './bytes';

/**
 * F4Jumble with its standard personalisations, so the
 * standard test vectors apply unchanged. It is an unkeyed 4-round Feistel permutation: every output byte depends
 * on every input byte, so a changed character in an address cannot leave a valid-looking pk_d or owner_d behind.
 */
const HASH_BYTES = 64;
const MIN_LENGTH = 48;
const MAX_LENGTH = 4_194_368;
const encoder = new TextEncoder();

function personalization(prefix: string, ...tail: number[]): Uint8Array {
  const out = new Uint8Array(16);
  out.set(encoder.encode(prefix));
  out.set(tail, 13);
  return out;
}

function roundH(round: number, input: Uint8Array, length: number): Uint8Array {
  return blake2b(input, {
    dkLen: length,
    personalization: personalization('UA_F4Jumble_H', round, 0, 0),
  });
}

function roundG(round: number, input: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let j = 0; j * HASH_BYTES < length; j++) {
    const block = blake2b(input, {
      dkLen: HASH_BYTES,
      personalization: personalization('UA_F4Jumble_G', round, j & 0xff, j >> 8),
    });
    out.set(block.subarray(0, Math.min(HASH_BYTES, length - j * HASH_BYTES)), j * HASH_BYTES);
  }
  return out;
}

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
  return a.map((byte, i) => byte ^ b[i]!);
}

function split(message: Uint8Array): [Uint8Array, Uint8Array] {
  if (message.length < MIN_LENGTH || message.length > MAX_LENGTH) {
    throw new RangeError(`F4Jumble takes ${MIN_LENGTH} to ${MAX_LENGTH} bytes`);
  }
  const left = Math.min(HASH_BYTES, Math.floor(message.length / 2));
  return [message.subarray(0, left), message.subarray(left)];
}

export function f4jumble(message: Uint8Array): Uint8Array {
  const [a, b] = split(message);
  const x = xor(b, roundG(0, a, b.length));
  const y = xor(a, roundH(0, x, a.length));
  const d = xor(x, roundG(1, y, x.length));
  const c = xor(y, roundH(1, d, y.length));
  return concatBytes(c, d);
}

export function f4jumbleInverse(jumbled: Uint8Array): Uint8Array {
  const [c, d] = split(jumbled);
  const y = xor(c, roundH(1, d, c.length));
  const x = xor(d, roundG(1, y, d.length));
  const a = xor(y, roundH(0, x, y.length));
  const b = xor(x, roundG(0, a, x.length));
  return concatBytes(a, b);
}
