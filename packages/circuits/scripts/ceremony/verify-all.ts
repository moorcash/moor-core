/**
 * Re-checks a published ceremony directory from scratch. Anyone can run it; it trusts nothing the coordinator wrote
 * except as a claim to check:
 *   - every file matches its recorded BLAKE2b-512 and SHA-256;
 *   - the deterministic starting files (pot_0000.ptau, each <circuit>_0000.zkey) recompute byte for byte;
 *   - `powersoftau verify` passes on the prepared phase-1 file, Lagrange sections included, and lists exactly the
 *     recorded contributions and beacon;
 *   - `zkey verify` passes on each final key against its r1cs and the phase-1 file, and lists exactly the recorded
 *     contributions and beacon;
 *   - each beacon was announced after the last contribution and before its drand round was out, and its value is
 *     SHA-256 of the round signature;
 *   - the verification key and the Solidity verifier regenerate identically from the final key;
 *   - with --recompile, the pinned circom rebuilds the same r1cs and wasm from the recorded source.
 * What it cannot check: that the drand signature is the League of Entropy's (use drand's client), that contributors
 * really published their hashes where the transcript says, or that the circuit is sound.
 */
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';

import { BUILD_DIR, PACKAGE_ROOT, compileCircuit } from '../circom';
import type { VerificationKeyJson } from '../contracts/verifier-sol';
import { checkBeaconRecord } from './beacon';
import {
  captureLogger,
  curve,
  powersOfTau,
  ptauContributions,
  zKey,
  zkeyContributions,
} from './snarkjs-api';
import type { ListedContribution } from './snarkjs-api';
import type { FileRef, Step } from './transcript';
import { checkFile, fileRef, readTranscript, recordedHashes } from './transcript';
import { rerenderVerifierSha256, verifierPath } from './verifier';

interface Result {
  check: string;
  ok: boolean;
  detail?: string;
}

/** Checks the steps' order and that the listed contributions (from snarkjs) are exactly the recorded ones. */
function checkChain(steps: readonly Step[], listed: ListedContribution[], dryRun: boolean): void {
  const kinds = steps.map((s) => s.kind).join(' ');
  if (!/^(init|import)( contribution)+ beacon( prepare)?$/.test(kinds))
    throw new Error(`unexpected step order: ${kinds}`);
  if (listed.map((c) => c.hash).join() !== recordedHashes(steps).join()) {
    throw new Error('the contributions snarkjs lists differ from the transcript');
  }
  const recorded = steps.filter((s) => s.kind === 'contribution' || s.kind === 'beacon');
  recorded.forEach((step, i) => {
    const entry = listed[i]!;
    if (step.kind === 'contribution' && step.contributor.name !== entry.name) {
      throw new Error(
        `contribution #${i + 1}: the file names "${entry.name}", the transcript "${step.contributor.name}"`,
      );
    }
    if (step.kind === 'beacon') {
      if (
        entry.beacon?.value !== step.beacon.value ||
        entry.beacon.iterationsExp !== step.beacon.iterationsExp
      ) {
        throw new Error('the beacon in the file differs from the recorded beacon');
      }
      const frozen = recorded[i - 1];
      if (!frozen) throw new Error('a beacon with no contribution before it');
      checkBeaconRecord(step.beacon, frozen.at, dryRun);
    }
  });
}

export async function verifyAll(dir: string, options: { recompile: boolean }): Promise<Result[]> {
  const t = readTranscript(dir);
  const results: Result[] = [];
  const scratch = join(dir, '.verify-all');
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });

  async function check(name: string, fn: () => Promise<string | void>): Promise<boolean> {
    try {
      const detail = await fn();
      results.push({ check: name, ok: true, ...(detail ? { detail } : {}) });
      process.stdout.write(`ok    ${name}${detail ? `: ${detail}` : ''}\n`);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({ check: name, ok: false, detail });
      process.stdout.write(`FAIL  ${name}: ${detail}\n`);
      return false;
    }
  }

  async function sameAsRecomputed(
    ref: FileRef,
    make: (out: string) => Promise<unknown>,
  ): Promise<string> {
    const out = join(scratch, ref.path.split('/').join('_'));
    await make(out);
    const actual = await fileRef(dir, out);
    if (actual.blake2b512 !== ref.blake2b512) throw new Error(`recomputed ${ref.path} differs`);
    return `blake2b-512 ${ref.blake2b512.slice(0, 16)}...`;
  }

  if (t.dryRun)
    process.stdout.write(
      'DRY RUN: local test contributors and a fixed test beacon. These keys are UNSAFE.\n',
    );

  const p1 = t.phase1;
  await check('phase 1: every recorded file is present and unchanged', async () => {
    for (const step of p1.steps) await checkFile(dir, step.file);
    return `${p1.steps.length} files`;
  });
  if (p1.origin === 'moor') {
    await check('phase 1: pot_0000.ptau recomputes from `powersoftau new`', async () =>
      sameAsRecomputed(p1.steps[0]!.file, async (out) =>
        powersOfTau.newAccumulator(await curve(), p1.power, out),
      ),
    );
  }
  const phase1Ok = await check(
    'phase 1: `powersoftau verify` on the prepared file, and the contribution list',
    async () => {
      if (!p1.final) throw new Error('phase 1 has no final file');
      const logger = captureLogger();
      if (!(await powersOfTau.verify(await checkFile(dir, p1.final), logger)))
        throw new Error('powersoftau verify failed');
      if (logger.messages.some((m) => m.includes('does not contain phase2 precalculated values'))) {
        throw new Error('the final file is not prepared for phase 2');
      }
      if (p1.origin === 'moor') checkChain(p1.steps, ptauContributions(logger.messages), t.dryRun);
      const contributions = p1.steps.filter((s) => s.kind === 'contribution').length;
      return p1.origin === 'moor'
        ? `power ${p1.power}, ${contributions} contributions + beacon`
        : `imported, power ${p1.power}`;
    },
  );

  for (const [circuit, p] of Object.entries(t.phase2)) {
    const ptau = join(dir, p1.final?.path ?? '');
    await check(`${circuit}: every recorded file is present and unchanged`, async () => {
      for (const ref of [
        p.r1cs,
        p.wasm,
        ...p.steps.map((s) => s.file),
        ...(p.verificationKey ? [p.verificationKey] : []),
      ]) {
        await checkFile(dir, ref);
      }
      return `${p.constraints} constraints, ${p.publicInputs} public inputs, source ${p.source} at ${p.sourceCommit.slice(0, 12)}${p.sourceDirty ? ' (uncommitted changes)' : ''}`;
    });
    if (options.recompile) {
      await check(`${circuit}: the pinned circom rebuilds the same r1cs and wasm`, async () => {
        const compiled = await compileCircuit(
          join(PACKAGE_ROOT, p.source),
          join(BUILD_DIR, 'ceremony-compile', `verify-${circuit}`),
        );
        const [r1cs, wasm] = [
          await fileRef(PACKAGE_ROOT, compiled.r1cs),
          await fileRef(PACKAGE_ROOT, compiled.wasm),
        ];
        if (r1cs.sha256 !== p.r1cs.sha256)
          throw new Error('the r1cs differs: is the checkout at the recorded commit?');
        if (wasm.sha256 !== p.wasm.sha256) throw new Error('the witness wasm differs');
        return `r1cs sha256 ${r1cs.sha256.slice(0, 16)}...`;
      });
    }
    if (!phase1Ok) continue;
    await check(`${circuit}: ${p.steps[0]!.file.path} recomputes from \`zkey new\``, async () =>
      sameAsRecomputed(p.steps[0]!.file, (out) => zKey.newZKey(join(dir, p.r1cs.path), ptau, out)),
    );
    await check(
      `${circuit}: \`zkey verify\` on the final key against the r1cs and ptau, and the contribution list`,
      async () => {
        if (!p.final) throw new Error('no final key');
        const logger = captureLogger();
        if (
          !(await zKey.verifyFromR1cs(
            join(dir, p.r1cs.path),
            ptau,
            join(dir, p.final.path),
            logger,
          ))
        ) {
          throw new Error('zkey verify failed');
        }
        checkChain(p.steps, zkeyContributions(logger.messages), t.dryRun);
        return `${p.steps.filter((s) => s.kind === 'contribution').length} contributions + beacon`;
      },
    );
    await check(`${circuit}: verification_key.json is the final key's`, async () => {
      if (!p.final || !p.verificationKey) throw new Error('no verification key');
      const exported = JSON.parse(
        JSON.stringify(await zKey.exportVerificationKey(join(dir, p.final.path))),
      ) as unknown;
      const stored = JSON.parse(readFileSync(join(dir, p.verificationKey.path), 'utf8')) as unknown;
      if (!isDeepStrictEqual(exported, stored))
        throw new Error('the stored verification key differs');
      return `sha256 ${p.verificationKey.sha256.slice(0, 16)}...`;
    });
    if (p.verifier) {
      const v = p.verifier;
      await check(
        `${circuit}: ${v.contract}.sol regenerates from the verification key`,
        async () => {
          const vk = JSON.parse(
            readFileSync(join(dir, p.verificationKey!.path), 'utf8'),
          ) as VerificationKeyJson;
          const sha = rerenderVerifierSha256(vk, v.contract, v.source, t.dryRun, scratch);
          if (sha !== v.sha256)
            throw new Error('the regenerated verifier differs from the recorded one');
          const deployed = verifierPath(dir, circuit, v.contract, t.dryRun);
          const onDisk = await fileRef(dir, deployed).catch(() => undefined);
          if (onDisk && onDisk.sha256 !== v.sha256)
            throw new Error(`${deployed} differs from the recorded verifier`);
          return `sha256 ${v.sha256.slice(0, 16)}...${onDisk ? '' : ` (${deployed} not present here)`}`;
        },
      );
    }
  }

  rmSync(scratch, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(
    failed
      ? `\n${failed} of ${results.length} checks FAILED\n`
      : `\nall ${results.length} checks passed\n`,
  );
  return results;
}
