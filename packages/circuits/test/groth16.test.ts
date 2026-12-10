/**
 * UNSAFE, TEST ONLY. One Groth16 setup, prove and verify of the depth-32 Merkle circuit, to show the circuit, the
 * BLS12-381 toolchain and snarkjs fit together. The powers of tau come from a single local contribution with fixed
 * entropy and the zkey has no phase-2 contribution, so anyone can forge proofs against these keys. Nothing produced
 * here may be used outside this test; production keys need a real multi-party ceremony.
 */
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import * as snarkjs from 'snarkjs';
import { afterAll, describe, expect, it } from 'vitest';

import { IncrementalMerkleTree } from '../src/index';
import { BUILD_DIR } from '../scripts/circom';
import { compileMain, releaseCurve } from './circom-harness';
import { fieldElements } from './inputs';

// 2^13 = 8,192 >= 7,744 constraints + 1 public input + 1.
const POWER = 13;
const UNSAFE_DIR = join(BUILD_DIR, 'unsafe-test-keys');
const UNSAFE_ENTROPY = 'UNSAFE fixed test entropy: anyone can recompute this toxic waste';

afterAll(releaseCurve);

async function unsafeTestPtau(): Promise<string> {
  mkdirSync(UNSAFE_DIR, { recursive: true });
  const final = join(UNSAFE_DIR, `unsafe_test_${POWER}_final.ptau`);
  if (existsSync(final)) return final;
  const curve = await snarkjs.curves.getCurveFromName('bls12381');
  const start = join(UNSAFE_DIR, `unsafe_test_${POWER}_0.ptau`);
  const contributed = join(UNSAFE_DIR, `unsafe_test_${POWER}_1.ptau`);
  await snarkjs.powersOfTau.newAccumulator(curve, POWER, start);
  await snarkjs.powersOfTau.contribute(
    start,
    contributed,
    'UNSAFE test contribution',
    UNSAFE_ENTROPY,
  );
  // Written under a temporary name and renamed, so an interrupted run never leaves a truncated file that the
  // existsSync check above would accept.
  const partial = `${final}.partial`;
  await snarkjs.powersOfTau.preparePhase2(contributed, partial);
  renameSync(partial, final);
  return final;
}

describe('Groth16 on MerkleInclusion(32) with UNSAFE test keys', () => {
  it('proves a valid membership and rejects a tampered public root', async () => {
    const circuit = await compileMain(
      'groth16_merkle_inclusion_32',
      'merkle.circom',
      '{public [root]} = MerkleInclusion(32)',
    );
    const ptau = await unsafeTestPtau();
    const zkey = join(UNSAFE_DIR, 'merkle_inclusion_32_unsafe_test.zkey');
    await snarkjs.zKey.newZKey(circuit.r1cs, ptau, zkey);
    const vkey = await snarkjs.zKey.exportVerificationKey(zkey);

    const tree = new IncrementalMerkleTree();
    fieldElements('groth16', 3).forEach((leaf) => tree.insert(leaf));
    const path = tree.path(1);
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(
      {
        root: tree.root.toString(),
        leaf: path.leaf.toString(),
        pathElements: path.pathElements.map(String),
        pathIndices: path.pathIndices.map(String),
      },
      circuit.wasm,
      zkey,
    );

    expect(proof.curve).toBe('bls12381');
    expect(publicSignals).toEqual([tree.root.toString()]);
    expect(await snarkjs.groth16.verify(vkey, publicSignals, proof)).toBe(true);
    expect(await snarkjs.groth16.verify(vkey, [(tree.root + 1n).toString()], proof)).toBe(false);
  }, 600_000);
});
