import { describe, expect, it } from 'vitest';

import {
  BLS12_381_R,
  MAX_SPONGE_INPUTS,
  compress,
  hash,
  poseidon2Permutation,
  spongeCapacity,
  tag,
} from '../src/index';

describe('tag', () => {
  it('reads the ASCII label as a big-endian integer', () => {
    expect(tag('A')).toBe(0x41n);
    expect(tag('MOOR/v1/nf')).toBe(BigInt(`0x${Buffer.from('MOOR/v1/nf').toString('hex')}`));
  });

  it('rejects labels it could not encode below 2^248', () => {
    expect(() => tag('')).toThrow(RangeError);
    expect(() => tag('x'.repeat(32))).toThrow(RangeError);
    expect(() => tag('MOOR/\u00e9')).toThrow(RangeError);
    expect(tag('x'.repeat(31)) < 1n << 248n).toBe(true);
  });
});

describe('compress', () => {
  it('is cell 1 of the permutation of [tag, left, right]', () => {
    const t = tag('MOOR/v1/node/L00');
    expect(compress(t, 3n, 4n)).toBe(poseidon2Permutation([t, 3n, 4n])[1]);
  });

  it('separates tags and orders children', () => {
    expect(compress(tag('MOOR/v1/node/L00'), 1n, 2n)).not.toBe(
      compress(tag('MOOR/v1/node/L01'), 1n, 2n),
    );
    expect(compress(tag('MOOR/v1/node/L00'), 1n, 2n)).not.toBe(
      compress(tag('MOOR/v1/node/L00'), 2n, 1n),
    );
  });

  it('rejects children outside the field and an out-of-range tag', () => {
    expect(() => compress(tag('t'), BLS12_381_R, 0n)).toThrow(RangeError);
    expect(() => compress(0n, 1n, 2n)).toThrow(RangeError);
    expect(() => compress(1n << 248n, 1n, 2n)).toThrow(RangeError);
  });
});

describe('sponge', () => {
  const t = tag('MOOR/v1/test');

  it('puts tag + n * 2^248 in the capacity cell', () => {
    expect(spongeCapacity(t, 3)).toBe(t + 3n * (1n << 248n));
    expect(spongeCapacity(t, MAX_SPONGE_INPUTS) < BLS12_381_R).toBe(true);
    expect(() => spongeCapacity(t, 0)).toThrow(RangeError);
    expect(() => spongeCapacity(t, MAX_SPONGE_INPUTS + 1)).toThrow(RangeError);
  });

  it('absorbs two elements per permutation and outputs cell 1', () => {
    const [a, b, c] = [5n, 6n, 7n];
    const first = poseidon2Permutation([spongeCapacity(t, 3), a, b]);
    const second = poseidon2Permutation([first[0]!, first[1]! + c, first[2]!]);
    expect(hash(t, [a, b, c])).toBe(second[1]);
  });

  it('keeps zero padding from colliding across lengths', () => {
    expect(hash(t, [1n, 2n, 3n])).not.toBe(hash(t, [1n, 2n, 3n, 0n]));
    expect(hash(t, [9n])).not.toBe(hash(t, [9n, 0n]));
  });

  it('never equals the compression of the same tag and pair', () => {
    expect(hash(t, [1n, 2n])).not.toBe(compress(t, 1n, 2n));
  });

  it('rejects inputs outside the field', () => {
    expect(() => hash(t, [1n, BLS12_381_R])).toThrow(RangeError);
  });
});
