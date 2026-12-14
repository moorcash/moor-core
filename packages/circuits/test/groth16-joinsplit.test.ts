/**
 * UNSAFE, TEST ONLY. One Groth16 setup, prove and verify of the two-lane join-split with the UNSAFE test powers of
 * tau (test/unsafe-ptau.ts) and no phase-2 contribution: anyone can forge proofs against these keys. It shows the
 * circuit proves with snarkjs on BLS12-381 and that the proof binds the public inputs, ext_data_hash included.
 */
import { join } from 'node:path';

import * as snarkjs from 'snarkjs';
import { afterAll, describe, expect, it } from 'vitest';

import { PUBLIC_INPUTS } from '../src/index';
import { BUILD_DIR, CIRCUITS_DIR, compileCircuit } from '../scripts/circom';
import { releaseCurve } from './circom-harness';
import { scenarios } from './joinsplit-fixtures';
import { UNSAFE_DIR, unsafeTestPtau } from './unsafe-ptau';

// 2^16 = 65,536 >= 38,647 constraints + 19 public inputs + 1; 2^15 is too small.
const POWER = 16;

afterAll(releaseCurve);

function toStrings(value: unknown): unknown {
  return Array.isArray(value) ? value.map(toStrings) : String(value);
}

async function prove(
  circuit: { wasm: string },
  zkey: string,
  tx: ReturnType<(typeof scenarios)[keyof typeof scenarios]>,
) {
  const input = Object.fromEntries(
    Object.entries(tx.input).map(([k, v]) => [k, toStrings(v)]),
  ) as Record<string, string>;
  return snarkjs.groth16.fullProve(input, circuit.wasm, zkey);
}

// Building the 2^16 test powers of tau and proving takes over an hour on a two-core CI runner, so on CI this test
// runs only in the weekly Heavy proofs workflow (MOOR_HEAVY_PROOFS=1). Every push still checks real proofs of this
// circuit through the forge fixture tests and runs the 2^13 Groth16 test.
const heavyProofs = !process.env.CI || process.env.MOOR_HEAVY_PROOFS === '1';

describe.skipIf(!heavyProofs)('Groth16 on JoinSplit(32) with UNSAFE test keys', () => {
  it('proves a withdrawal and a swap and rejects any changed public input', async () => {
    const circuit = await compileCircuit(
      join(CIRCUITS_DIR, 'main', 'joinsplit_32.circom'),
      join(BUILD_DIR, 'test', 'groth16_joinsplit_32'),
    );
    const ptau = await unsafeTestPtau(POWER);
    const zkey = join(UNSAFE_DIR, 'joinsplit_32_unsafe_test.zkey');
    await snarkjs.zKey.newZKey(circuit.r1cs, ptau, zkey);
    const vkey = await snarkjs.zKey.exportVerificationKey(zkey);
    expect((vkey as { nPublic: number }).nPublic).toBe(PUBLIC_INPUTS.length);

    for (const tx of [scenarios.relayedWithdrawalWithRefund(), scenarios.relayedSwapWithChange()]) {
      const { proof, publicSignals } = await prove(circuit, zkey, tx);
      expect(proof.curve).toBe('bls12381');
      expect(publicSignals).toEqual(tx.publicSignals.map(String));
      expect(await snarkjs.groth16.verify(vkey, publicSignals, proof)).toBe(true);

      for (const [i, name] of PUBLIC_INPUTS.entries()) {
        const tampered = [...publicSignals];
        tampered[i] = (BigInt(tampered[i]!) + 1n).toString();
        expect(await snarkjs.groth16.verify(vkey, tampered, proof), name).toBe(false);
      }
    }
  }, 10_800_000);
});
