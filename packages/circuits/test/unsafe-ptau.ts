/**
 * UNSAFE, TEST ONLY. Powers of tau from a single local contribution with fixed, published entropy: anyone can
 * recompute the toxic waste and forge proofs against any key made from these files. They live under build/ (which
 * git ignores) and must never leave a test; production keys need a real multi-party ceremony.
 */
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import * as snarkjs from 'snarkjs';

import { BUILD_DIR } from '../scripts/circom';

export const UNSAFE_DIR = join(BUILD_DIR, 'unsafe-test-keys');
const UNSAFE_ENTROPY = 'UNSAFE fixed test entropy: anyone can recompute this toxic waste';

/** A phase-2-ready ptau for circuits of up to 2^power constraints (plus public inputs), cached across runs. */
export async function unsafeTestPtau(power: number): Promise<string> {
  mkdirSync(UNSAFE_DIR, { recursive: true });
  const final = join(UNSAFE_DIR, `unsafe_test_${power}_final.ptau`);
  if (existsSync(final)) return final;
  const curve = await snarkjs.curves.getCurveFromName('bls12381');
  const start = join(UNSAFE_DIR, `unsafe_test_${power}_0.ptau`);
  const contributed = join(UNSAFE_DIR, `unsafe_test_${power}_1.ptau`);
  await snarkjs.powersOfTau.newAccumulator(curve, power, start);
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
