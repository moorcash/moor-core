import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { compress, hash, nodeTag, poseidon2Permutation, tag } from '../src/index';
import type { CompiledCircuit } from '../scripts/circom';
import { compileMain, constraintCount, outputs, releaseCurve } from './circom-harness';
import { poseidon2Reference } from './fixtures';
import { EDGE_VALUES, fieldElements } from './inputs';

const R1CS_PER_PERMUTATION = 240;

afterAll(releaseCurve);

describe('circom Poseidon2Permutation', () => {
  let circuit: CompiledCircuit;
  beforeAll(async () => {
    circuit = await compileMain(
      'poseidon2_permutation',
      'poseidon2.circom',
      '= Poseidon2Permutation()',
    );
  });

  it('reproduces the reference perm_3 KAT', async () => {
    expect(await outputs(circuit, { in: poseidon2Reference.kat.input }, 3)).toEqual(
      poseidon2Reference.kat.output,
    );
  });

  it('equals the TypeScript reference on edge and random states', async () => {
    const random = fieldElements('permutation', 24);
    const states = [
      [EDGE_VALUES[2]!, EDGE_VALUES[2]!, EDGE_VALUES[2]!],
      [EDGE_VALUES[0]!, EDGE_VALUES[1]!, EDGE_VALUES[2]!],
      ...Array.from({ length: 8 }, (_, i) => random.slice(i * 3, i * 3 + 3)),
    ];
    for (const state of states) {
      expect(await outputs(circuit, { in: state }, 3)).toEqual(poseidon2Permutation(state));
    }
  });

  it('costs 3 constraints per S-box, 80 S-boxes', async () => {
    expect(await constraintCount(circuit)).toBe(R1CS_PER_PERMUTATION);
  });
});

describe('circom Poseidon2Compress', () => {
  const nodeTag7 = nodeTag(7);
  let circuit: CompiledCircuit;
  beforeAll(async () => {
    circuit = await compileMain(
      'poseidon2_compress',
      'poseidon2.circom',
      `= Poseidon2Compress(${nodeTag7})`,
    );
  });

  it('equals the TypeScript reference on edge and random pairs', async () => {
    const random = fieldElements('compress', 10);
    const pairs = [
      [0n, 0n],
      [EDGE_VALUES[2]!, EDGE_VALUES[1]!],
      ...Array.from({ length: 5 }, (_, i) => random.slice(i * 2, i * 2 + 2)),
    ];
    for (const [left, right] of pairs) {
      expect(await outputs(circuit, { in: [left!, right!] }, 1)).toEqual([
        compress(nodeTag7, left!, right!),
      ]);
    }
  });

  it('costs one permutation: the constant tag saves nothing because M_E mixes it first', async () => {
    expect(await constraintCount(circuit)).toBe(R1CS_PER_PERMUTATION);
  });
});

// Arity and tag per use (hash-and-tree.md 5.2 registry); 2 and 5 are covered for the padding paths.
const SPONGES: { label: string; n: number }[] = [
  { label: 'MOOR/v1/empty-leaf', n: 1 },
  { label: 'MOOR/v1/test/two', n: 2 },
  { label: 'MOOR/v1/owner', n: 3 },
  { label: 'MOOR/v1/nf', n: 4 },
  { label: 'MOOR/v1/test/five', n: 5 },
  { label: 'MOOR/v1/note-cm', n: 6 },
];

describe.each(SPONGES)('circom Poseidon2Sponge($n, $label)', ({ label, n }) => {
  const domainTag = tag(label);
  let circuit: CompiledCircuit;
  beforeAll(async () => {
    circuit = await compileMain(
      `poseidon2_sponge_${n}`,
      'poseidon2.circom',
      `= Poseidon2Sponge(${n}, ${domainTag})`,
    );
  });

  it('equals the TypeScript reference on edge and random inputs', async () => {
    const random = fieldElements(`sponge-${n}`, 3 * n);
    const vectors = [
      Array.from({ length: n }, (_, i) => EDGE_VALUES[i % 3]!),
      ...Array.from({ length: 3 }, (_, i) => random.slice(i * n, (i + 1) * n)),
    ];
    for (const inputs of vectors) {
      expect(await outputs(circuit, { in: inputs }, 1)).toEqual([hash(domainTag, inputs)]);
    }
  });

  it('costs one permutation per two inputs', async () => {
    expect(await constraintCount(circuit)).toBe(R1CS_PER_PERMUTATION * Math.ceil(n / 2));
  });
});
