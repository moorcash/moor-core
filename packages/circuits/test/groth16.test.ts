/**
 * UNSAFE, TEST ONLY. One Groth16 setup, prove and verify of the depth-32 Merkle circuit, to show the circuit, the
 * BLS12-381 toolchain and snarkjs fit together. The powers of tau come from a single local contribution with fixed
 * entropy and the zkey has no phase-2 contribution, so anyone can forge proofs against these keys. Nothing produced
 * here may be used outside this test; production keys need a real multi-party ceremony.
 */
import { join } from 'node:path';

import * as snarkjs from 'snarkjs';
import { afterAll, describe, expect, it } from 'vitest';

import { IncrementalMerkleTree } from '../src/index';
import { compileMain, releaseCurve } from './circom-harness';
import { fieldElements } from './inputs';
import { UNSAFE_DIR, unsafeTestPtau } from './unsafe-ptau';

// 2^13 = 8,192 >= 7,744 constraints + 1 public input + 1.
const POWER = 13;

afterAll(releaseCurve);

describe('Groth16 on MerkleInclusion(32) with UNSAFE test keys', () => {
  it('proves a valid membership and rejects a tampered public root', async () => {
    const circuit = await compileMain(
      'groth16_merkle_inclusion_32',
      'merkle.circom',
      '{public [root]} = MerkleInclusion(32)',
    );
    const ptau = await unsafeTestPtau(POWER);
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
