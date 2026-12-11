/**
 * DRY RUN of the whole ceremony on one machine: MOOR's own phase 1, three local test contributors per phase, the
 * fixed test beacon, phase 2 for a circuit, the verifier, a proof checked by snarkjs and by the generated Solidity
 * verifier in forge, and verify-all. It rehearses the procedure and tests the scripts; its keys are UNSAFE, because
 * one machine saw every contribution. Output goes under build/ (git ignores it).
 *
 *   pnpm --filter @moor/circuits ceremony:dry-run [--power 16] [--circuit circuits/main/joinsplit_32.circom]
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

import { scenarios } from '../../test/joinsplit-fixtures';
import { BUILD_DIR } from '../circom';
import {
  beaconAnnounce,
  contribute,
  phase1Accept,
  phase1Beacon,
  phase1New,
  phase1Prepare,
  phase2Accept,
  phase2Beacon,
  phase2Finalize,
  phase2New,
} from './ceremony';
import { releaseCurve } from './snarkjs-api';
import { head, readTranscript } from './transcript';
import { checkVerifier, writeVerifier } from './verifier';
import { verifyAll } from './verify-all';

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    power: { type: 'string', default: '16' },
    circuit: { type: 'string', default: 'circuits/main/joinsplit_32.circom' },
    dir: { type: 'string', default: join(BUILD_DIR, 'ceremony', 'dry-run') },
  },
});
const dir = values.dir;
const circuit = basename(values.circuit, '.circom');
const contributors = ['dry-run-alice', 'dry-run-bob', 'dry-run-carol'];
const outbox = join(dir, 'contributors');
const started = Date.now();

function step(text: string): void {
  process.stdout.write(`\n[DRY RUN ${((Date.now() - started) / 1000).toFixed(0)} s] ${text}\n`);
}

const toStrings = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(toStrings) : String(value);

try {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(outbox, { recursive: true });

  step(`phase 1: powersoftau new, power ${values.power}`);
  await phase1New(dir, { label: 'DRY RUN, UNSAFE', power: Number(values.power), dryRun: true });
  for (const id of contributors) {
    step(`phase 1: ${id} contributes on their machine, the coordinator verifies and accepts`);
    const out = join(outbox, `${id}.ptau`);
    const receipt = await contribute(
      join(dir, head(readTranscript(dir).phase1.steps).path),
      out,
      `${id} (DRY RUN)`,
    );
    await phase1Accept(dir, { file: out, contributorId: id, receipt });
  }

  step('phase 1: a contribution built on an old file is refused');
  const fork = join(outbox, 'fork.ptau');
  await contribute(join(dir, 'phase1', 'pot_0000.ptau'), fork, 'fork (DRY RUN)');
  const refused = await phase1Accept(dir, { file: fork, contributorId: 'fork' }).then(
    () => false,
    (error: Error) => (process.stdout.write(`refused as expected: ${error.message}\n`), true),
  );
  if (!refused) throw new Error('a forked contribution was accepted');

  step('phase 1: test beacon, then prepare phase 2 (the slow step)');
  beaconAnnounce(dir, { source: 'test', iterationsExp: 10, minLeadMinutes: 0 });
  await phase1Beacon(dir, {});
  await phase1Prepare(dir);

  step(`phase 2: ${values.circuit}`);
  await phase2New(dir, values.circuit);
  for (const id of contributors) {
    step(`phase 2: ${id} contributes, the coordinator verifies and accepts`);
    const out = join(outbox, `${id}_${circuit}.zkey`);
    const receipt = await contribute(
      join(dir, head(readTranscript(dir).phase2[circuit]!.steps).path),
      out,
      `${id} (DRY RUN)`,
    );
    await phase2Accept(dir, circuit, { file: out, contributorId: id, receipt });
  }
  beaconAnnounce(dir, { circuit, source: 'test', iterationsExp: 10, minLeadMinutes: 0 });
  await phase2Beacon(dir, circuit, {});
  step('phase 2: finalize (zkey verify from the r1cs) and export the verification key');
  await phase2Finalize(dir, circuit);

  // The verifier renderer is built for IJoinSplitVerifier (the 19 public inputs of PUBLIC_INPUTS); other circuits
  // stop at the key.
  if (circuit === 'joinsplit_32') {
    step('Solidity verifier from the ceremony key');
    await writeVerifier(dir, circuit, 'JoinSplitVerifier_UNSAFE_DRY_RUN');
    step('a proof from the final key, checked by snarkjs and by the generated verifier in forge');
    const tx = scenarios.relayedWithdrawalWithRefund();
    const input = Object.fromEntries(Object.entries(tx.input).map(([k, v]) => [k, toStrings(v)]));
    await checkVerifier(dir, circuit, input, join(dir, 'phase2', circuit, 'forge-check'));
  }

  step('verify-all, as an outside verifier would run it');
  const results = await verifyAll(dir, { recompile: true });
  if (results.some((r) => !r.ok)) throw new Error('verify-all failed');
  if (existsSync(outbox)) rmSync(outbox, { recursive: true, force: true });
  step(`done: ${dir}`);
} finally {
  await releaseCurve();
}
