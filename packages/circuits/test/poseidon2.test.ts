import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { BLS12_381_R, poseidon2Permutation } from '../src/index';
import {
  POSEIDON2_T3_INTERNAL_DIAG_MINUS_ONE,
  POSEIDON2_T3_ROUND_CONSTANTS,
} from '../src/poseidon2-constants';
import { GENERATED_FILES, generateRoundConstants, renderCircom } from '../scripts/constants';
import { poseidon2Reference } from './fixtures';

describe('Poseidon2 constants (reference POSEIDON2_BLS_3_PARAMS)', () => {
  it('the Grain LFSR reproduces the published round constants', () => {
    expect(generateRoundConstants()).toEqual(poseidon2Reference.roundConstants);
  });

  it('both generated constants files match the Grain output', () => {
    expect(POSEIDON2_T3_ROUND_CONSTANTS).toEqual(generateRoundConstants());
    expect(readFileSync(GENERATED_FILES.circom, 'utf8')).toBe(
      renderCircom(generateRoundConstants()),
    );
  });

  it('uses the published internal diagonal and matrix', () => {
    expect(POSEIDON2_T3_INTERNAL_DIAG_MINUS_ONE).toEqual(poseidon2Reference.matDiagM1);
    const internal = [0, 1, 2].map((i) =>
      [0, 1, 2].map((j) => (i === j ? 1n + POSEIDON2_T3_INTERNAL_DIAG_MINUS_ONE[i]! : 1n)),
    );
    expect(internal).toEqual(poseidon2Reference.matInternal);
  });
});

describe('Poseidon2 permutation', () => {
  it('reproduces the reference perm_3 KAT', () => {
    expect(poseidon2Permutation(poseidon2Reference.kat.input)).toEqual(
      poseidon2Reference.kat.output,
    );
  });

  it('rejects inputs outside the field instead of reducing them', () => {
    expect(() => poseidon2Permutation([BLS12_381_R, 0n, 0n])).toThrow(RangeError);
    expect(() => poseidon2Permutation([-1n, 0n, 0n])).toThrow(RangeError);
    expect(() => poseidon2Permutation([0n, 0n])).toThrow(RangeError);
  });
});
