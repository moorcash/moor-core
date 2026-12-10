import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BLS12_381_R, IncrementalMerkleTree, TREE_DEPTH } from '../src/index';
import type { MerklePath } from '../src/index';
import { BUILD_DIR, CIRCUITS_DIR } from '../scripts/circom';
import type { CompiledCircuit } from '../scripts/circom';
import {
  compileMain,
  constraintCount,
  failingConstraints,
  releaseCurve,
  satisfiesR1cs,
  witness,
  witnessIndex,
} from './circom-harness';
import { fieldElements } from './inputs';

afterAll(releaseCurve);

function inclusionInput(root: bigint, path: MerklePath) {
  return {
    root,
    leaf: path.leaf,
    pathElements: path.pathElements,
    pathIndices: path.pathIndices.map(BigInt),
  };
}

// Line-ending agnostic, so a CRLF checkout still finds it.
const BOOLEAN_CHECK = /^ *pathIndices\[h\] \* \(pathIndices\[h\] - 1\) === 0;\r?\n/gm;

function mod(x: bigint): bigint {
  return ((x % BLS12_381_R) + BLS12_381_R) % BLS12_381_R;
}

function inverse(x: bigint): bigint {
  let result = 1n;
  let base = mod(x);
  for (let e = BLS12_381_R - 2n; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * base) % BLS12_381_R;
    base = (base * base) % BLS12_381_R;
  }
  return result;
}

/**
 * The attack the boolean check exists for. Without it, any non-member x proves membership: with the real level-0
 * pair (left, right), sibling s = left + right - x and index b = (left - x) / (s - x) make the swap
 * b * (s - x) = left - x, so the hasher sees exactly (left, right) and every level above, and the root, are the
 * real ones. Returns the forged input and the forged level-0 swap wire.
 */
function forgeLevelZero(path: MerklePath, x: bigint) {
  const sibling = path.pathElements[0]!;
  const [left, right] = path.pathIndices[0] ? [sibling, path.leaf] : [path.leaf, sibling];
  const s = mod(left + right - x);
  const b = mod((left - x) * inverse(s - x));
  return {
    input: {
      leaf: x,
      pathElements: [s, ...path.pathElements.slice(1)],
      pathIndices: [b, ...path.pathIndices.slice(1).map(BigInt)],
    },
    swap: mod(left - x),
  };
}

describe('circom MerkleInclusion(32)', () => {
  const tree = new IncrementalMerkleTree();
  const leaves = fieldElements('merkle-circuit', 5);
  leaves.forEach((leaf) => tree.insert(leaf));
  let circuit: CompiledCircuit;

  beforeAll(async () => {
    circuit = await compileMain(
      'merkle_inclusion_32',
      'merkle.circom',
      '{public [root]} = MerkleInclusion(32)',
    );
  });

  it('accepts the path of every leaf of a TypeScript tree', async () => {
    for (let i = 0; i < leaves.length; i++) {
      const w = await witness(circuit, inclusionInput(tree.root, tree.path(i)));
      expect(await satisfiesR1cs(circuit, w)).toBe(true);
    }
  });

  it('rejects a wrong leaf', async () => {
    const path = { ...tree.path(3), leaf: leaves[2]! };
    await expect(witness(circuit, inclusionInput(tree.root, path))).rejects.toThrow();
  });

  it('rejects a wrong sibling', async () => {
    const path = tree.path(3);
    const pathElements = [...path.pathElements];
    pathElements[4] = (pathElements[4]! + 1n) % BLS12_381_R;
    await expect(
      witness(circuit, inclusionInput(tree.root, { ...path, pathElements })),
    ).rejects.toThrow();
  });

  it('rejects the right path at the wrong position', async () => {
    const path = tree.path(3);
    const pathIndices = [...path.pathIndices];
    pathIndices[0] = 0;
    await expect(
      witness(circuit, inclusionInput(tree.root, { ...path, pathIndices })),
    ).rejects.toThrow();
  });

  describe('non-boolean path index forgery', () => {
    const nonMember = fieldElements('merkle-forgery', 1)[0]!;
    const { input: forged, swap } = forgeLevelZero(tree.path(3), nonMember);
    const forgedInput = { root: tree.root, ...forged };

    // Overwrites the forged wires in a valid witness of the same leaf position; every other wire, the hash
    // internals included, is unchanged because the hasher inputs are unchanged.
    async function forgedWitness(target: CompiledCircuit): Promise<bigint[]> {
      const w = await witness(target, inclusionInput(tree.root, tree.path(3)));
      w[witnessIndex(target, 'main.leaf')] = forged.leaf;
      w[witnessIndex(target, 'main.pathElements[0]')] = forged.pathElements[0]!;
      w[witnessIndex(target, 'main.pathIndices[0]')] = forged.pathIndices[0]!;
      w[witnessIndex(target, 'main.computed.swap[0]')] = swap;
      return w;
    }

    it('is rejected by the witness generator', async () => {
      expect(forged.pathIndices[0]! > 1n).toBe(true);
      await expect(witness(circuit, forgedInput)).rejects.toThrow();
    });

    it('breaks exactly one constraint, the boolean check', async () => {
      expect(await failingConstraints(circuit, await forgedWitness(circuit))).toHaveLength(1);
    });

    it('is accepted by a copy of the circuit without the boolean check, so the tests above would catch its removal', async () => {
      const source = readFileSync(join(CIRCUITS_DIR, 'merkle.circom'), 'utf8');
      expect(source.match(BOOLEAN_CHECK)).toHaveLength(1);
      writeFileSync(
        join(BUILD_DIR, 'test', 'merkle_without_boolean_check.circom'),
        source.replace(BOOLEAN_CHECK, ''),
      );
      const weakened = await compileMain(
        'merkle_inclusion_32_without_boolean_check',
        'merkle_without_boolean_check.circom',
        '{public [root]} = MerkleInclusion(32)',
      );
      expect(await constraintCount(weakened)).toBe(TREE_DEPTH * (240 + 1));
      await expect(witness(weakened, forgedInput)).resolves.toBeDefined();
      expect(await satisfiesR1cs(weakened, await forgedWitness(weakened))).toBe(true);
    });
  });

  it('costs 242 constraints per level: hash, boolean check, swap', async () => {
    expect(await constraintCount(circuit)).toBe(TREE_DEPTH * (240 + 1 + 1));
  });
});
