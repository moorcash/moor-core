/**
 * Coordinator and contributor steps of MOOR's Groth16 setup on BLS12-381: a phase 1 (MOOR's own Powers of Tau, or an
 * imported public one pinned by hash) shared by every circuit, then one phase 2 per circuit. Every step checks the
 * file it receives with snarkjs before the transcript records it, and nothing here ever sees a contributor's entropy.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

import { BUILD_DIR, PACKAGE_ROOT, compileCircuit } from '../circom';
import { announce, resolve } from './beacon';
import {
  captureLogger,
  curve,
  powersOfTau,
  ptauContributions,
  r1cs as r1csApi,
  toHex,
  zKey,
  zkeyContributions,
} from './snarkjs-api';
import type { ListedContribution } from './snarkjs-api';
import type { BeaconAnnouncement, Contributor, Phase2, Step, Transcript } from './transcript';
import {
  TRANSCRIPT_FORMAT,
  checkFile,
  fileRef,
  head,
  now,
  pad,
  readTranscript,
  recordedHashes,
  writeTranscript,
} from './transcript';

// snarkjs's package exports hide its package.json, so read the installed copies directly.
const versionOf = (pkg: string): string =>
  (
    JSON.parse(readFileSync(join(PACKAGE_ROOT, 'node_modules', pkg, 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;

/** BLS12-381 base field modulus, as a ptau header stores it (little-endian, 48 bytes). */
const BLS12_381_Q =
  0x1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaabn;

/** Reads `power` from a ptau header (section 1) and checks the file is on BLS12-381. */
export function ptauPower(path: string): number {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(4096);
    readSync(fd, buf, 0, buf.length, 0);
    if (buf.toString('ascii', 0, 4) !== 'ptau') throw new Error(`${path} is not a ptau file`);
    let pos = 12;
    for (let i = 0; i < buf.readUInt32LE(8); i++) {
      const type = buf.readUInt32LE(pos);
      const size = Number(buf.readBigUInt64LE(pos + 4));
      if (type === 1) {
        const n8 = buf.readUInt32LE(pos + 12);
        const q = BigInt(
          `0x${Buffer.from(buf.subarray(pos + 16, pos + 16 + n8))
            .reverse()
            .toString('hex')}`,
        );
        if (q !== BLS12_381_Q) throw new Error(`${path} is not a BLS12-381 ptau`);
        return buf.readUInt32LE(pos + 16 + n8);
      }
      pos += 12 + size;
    }
    throw new Error(`${path} has no header section`);
  } finally {
    closeSync(fd);
  }
}

function contributorOf(listed: ListedContribution, id: string, attestation?: string): Contributor {
  return { id, name: listed.name, ...(attestation ? { attestation } : {}) };
}

/** Checks that `listed` is the recorded list plus exactly one new entry, and returns that entry. */
function newEntry(listed: ListedContribution[], steps: readonly Step[]): ListedContribution {
  const recorded = recordedHashes(steps);
  if (listed.length !== recorded.length + 1) {
    throw new Error(
      `expected ${recorded.length + 1} contributions in the file, found ${listed.length}`,
    );
  }
  recorded.forEach((hash, i) => {
    if (listed[i]!.hash !== hash)
      throw new Error(`contribution #${i + 1} differs from the recorded one`);
  });
  return listed.at(-1)!;
}

function stepsOf(t: Transcript, circuit?: string): Step[] {
  return circuit === undefined ? t.phase1.steps : phase2Of(t, circuit).steps;
}

export function phase2Of(t: Transcript, circuit: string): Phase2 {
  const p = t.phase2[circuit];
  if (!p) throw new Error(`no phase 2 for ${circuit}; run p2-new first`);
  return p;
}

function assertOpen(t: Transcript, circuit?: string): void {
  const phase = circuit === undefined ? t.phase1 : phase2Of(t, circuit);
  if (phase.beacon)
    throw new Error('the beacon is announced: this phase takes no more contributions');
  if (circuit === undefined && t.phase1.origin === 'import')
    throw new Error('an imported phase 1 takes no contributions');
}

// ---------------------------------------------------------------- phase 1

export async function phase1New(
  dir: string,
  options: { label: string; power: number; dryRun: boolean },
): Promise<void> {
  if (existsSync(join(dir, 'transcript.json'))) throw new Error(`${dir} already holds a ceremony`);
  if (options.power < 1 || options.power > 28) throw new Error('power must be 1 to 28');
  mkdirSync(join(dir, 'phase1'), { recursive: true });
  const out = join(dir, 'phase1', `pot_${pad(0)}.ptau`);
  // Deterministic: anyone can recompute this file, and verify-all does.
  await powersOfTau.newAccumulator(await curve(), options.power, out);
  writeTranscript(dir, {
    format: TRANSCRIPT_FORMAT,
    label: options.label,
    dryRun: options.dryRun,
    curve: 'bls12381',
    toolchain: {
      snarkjs: versionOf('snarkjs'),
      circom: `2.2.3 (circom2 ${versionOf('circom2')})`,
      node: process.version,
    },
    createdAt: now(),
    phase1: {
      power: options.power,
      origin: 'moor',
      steps: [{ kind: 'init', file: await fileRef(dir, out), at: now() }],
    },
    phase2: {},
  });
}

/**
 * Starts from a public ptau instead of MOOR's own phase 1. The file must match a hash published by its ceremony,
 * and pass `powersoftau verify`. A prepared file (with the phase-2 sections) becomes the phase-1 final directly.
 */
export async function phase1Import(
  dir: string,
  options: { label: string; ptau: string; blake2b512: string; origin: string },
): Promise<void> {
  if (existsSync(join(dir, 'transcript.json'))) throw new Error(`${dir} already holds a ceremony`);
  mkdirSync(join(dir, 'phase1'), { recursive: true });
  const target = join(dir, 'phase1', `imported_${basename(options.ptau)}`);
  copyFileSync(options.ptau, target);
  const file = await fileRef(dir, target);
  if (file.blake2b512 !== options.blake2b512.toLowerCase()) {
    throw new Error(`blake2b-512 of ${options.ptau} is ${file.blake2b512}, not the pinned value`);
  }
  const logger = captureLogger();
  if (!(await powersOfTau.verify(target, logger)))
    throw new Error(`${options.ptau} fails powersoftau verify`);
  const prepared = !logger.messages.some((m) =>
    m.includes('does not contain phase2 precalculated values'),
  );
  writeTranscript(dir, {
    format: TRANSCRIPT_FORMAT,
    label: options.label,
    dryRun: false,
    curve: 'bls12381',
    toolchain: {
      snarkjs: versionOf('snarkjs'),
      circom: `2.2.3 (circom2 ${versionOf('circom2')})`,
      node: process.version,
    },
    createdAt: now(),
    phase1: {
      power: ptauPower(target),
      origin: 'import',
      steps: [{ kind: 'import', file, origin: options.origin, at: now() }],
      ...(prepared ? { final: file } : {}),
    },
    phase2: {},
  });
}

// ---------------------------------------------------------------- contributors

export interface Receipt {
  kind: 'ptau' | 'zkey';
  input: string;
  output: string;
  name: string;
  contributionHash: string;
  outputBlake2b512: string;
  contributedAt: string;
}

/**
 * What a contributor runs on their own machine: one contribution from `input` to `output`. The entropy is 64 bytes
 * from the operating system's CSPRNG, which snarkjs hashes together with 64 more of its own; it is never printed,
 * logged or written, and is gone when the process exits. The receipt holds only public values: the contributor
 * publishes its contribution hash through their own channel and sends `output` back to the coordinator.
 */
export async function contribute(input: string, output: string, name: string): Promise<Receipt> {
  if (!name.trim())
    throw new Error('--name is required: it is written into the file and shown to every verifier');
  if (existsSync(output)) throw new Error(`${output} exists; pick a new output path`);
  const kind = input.endsWith('.ptau') ? 'ptau' : input.endsWith('.zkey') ? 'zkey' : undefined;
  if (!kind || !output.endsWith(`.${kind}`))
    throw new Error('input and output must both be .ptau or both .zkey');
  const hash =
    kind === 'ptau'
      ? await powersOfTau.contribute(input, output, name, randomBytes(64).toString('hex'))
      : await zKey.contribute(input, output, name, randomBytes(64).toString('hex'));
  const receipt: Receipt = {
    kind,
    input: basename(input),
    output: basename(output),
    name,
    contributionHash: toHex(hash),
    outputBlake2b512: (await fileRef(process.cwd(), output)).blake2b512,
    contributedAt: now(),
  };
  writeFileSync(`${output}.receipt.json`, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

function checkReceipt(
  receipt: Receipt | undefined,
  listed: ListedContribution,
  blake2b512: string,
): void {
  if (!receipt) return;
  if (receipt.contributionHash !== listed.hash)
    throw new Error("the receipt's contribution hash differs from the file");
  if (receipt.outputBlake2b512 !== blake2b512)
    throw new Error('the receipt is for a different file');
}

export async function phase1Accept(
  dir: string,
  options: {
    file: string;
    contributorId: string;
    attestation?: string | undefined;
    receipt?: Receipt | undefined;
  },
): Promise<string> {
  const t = readTranscript(dir);
  assertOpen(t);
  if (ptauPower(options.file) !== t.phase1.power) throw new Error('the file has a different power');
  const logger = captureLogger();
  if (!(await powersOfTau.verify(options.file, logger)))
    throw new Error(`${options.file} fails powersoftau verify`);
  const listed = newEntry(ptauContributions(logger.messages), t.phase1.steps);
  if (listed.beacon) throw new Error('the new entry is a beacon, not a contribution');
  const target = join(dir, 'phase1', `pot_${pad(t.phase1.steps.length)}.ptau`);
  copyFileSync(options.file, target);
  const file = await fileRef(dir, target);
  checkReceipt(options.receipt, listed, file.blake2b512);
  t.phase1.steps.push({
    kind: 'contribution',
    file,
    contributionHash: listed.hash,
    contributor: contributorOf(listed, options.contributorId, options.attestation),
    ...(options.receipt ? { contributedAt: options.receipt.contributedAt } : {}),
    at: now(),
  });
  writeTranscript(dir, t);
  return listed.hash;
}

// ---------------------------------------------------------------- beacons

export function beaconAnnounce(
  dir: string,
  options: {
    circuit?: string | undefined;
    source: string;
    round?: number | undefined;
    iterationsExp: number;
    minLeadMinutes: number;
  },
): BeaconAnnouncement {
  const t = readTranscript(dir);
  assertOpen(t, options.circuit);
  const announcement = announce(stepsOf(t, options.circuit), { ...options, dryRun: t.dryRun });
  if (options.circuit === undefined) t.phase1.beacon = announcement;
  else phase2Of(t, options.circuit).beacon = announcement;
  writeTranscript(dir, t);
  return announcement;
}

export async function phase1Beacon(
  dir: string,
  value: { randomness?: string | undefined; signature?: string | undefined },
): Promise<string> {
  const t = readTranscript(dir);
  const beacon = resolve(t.phase1.beacon, value);
  if (t.phase1.steps.at(-1)?.kind !== 'contribution')
    throw new Error('the beacon is already applied');
  const input = join(dir, head(t.phase1.steps).path);
  const target = join(dir, 'phase1', `pot_${pad(t.phase1.steps.length)}.ptau`);
  const hash = await powersOfTau.beacon(
    input,
    target,
    beaconName(beacon),
    beacon.value,
    beacon.iterationsExp,
  );
  if (!hash) throw new Error('snarkjs rejected the beacon');
  t.phase1.steps.push({
    kind: 'beacon',
    file: await fileRef(dir, target),
    contributionHash: toHex(hash),
    beacon,
    at: now(),
  });
  writeTranscript(dir, t);
  return toHex(hash);
}

function beaconName(beacon: { source: string; round?: number }): string {
  return beacon.source === 'test'
    ? 'DRY RUN test beacon'
    : `beacon: drand quicknet round ${beacon.round}`;
}

/** Turns the finished phase 1 into the phase-2-ready file and checks it end to end, Lagrange sections included. */
export async function phase1Prepare(dir: string): Promise<void> {
  const t = readTranscript(dir);
  if (t.phase1.final) throw new Error('phase 1 is already prepared');
  const last = t.phase1.steps.at(-1);
  // An imported file that is not yet prepared goes straight to prepare; MOOR's own phase 1 needs its beacon first.
  if (last?.kind !== 'beacon' && last?.kind !== 'import') {
    throw new Error('apply the phase-1 beacon before preparing phase 2');
  }
  const target = join(dir, 'phase1', 'pot_final.ptau');
  await powersOfTau.preparePhase2(join(dir, last.file.path), target);
  const logger = captureLogger();
  if (!(await powersOfTau.verify(target, logger)))
    throw new Error('the prepared ptau fails powersoftau verify');
  const listed = ptauContributions(logger.messages).map((c) => c.hash);
  if (t.phase1.origin === 'moor' && listed.join() !== recordedHashes(t.phase1.steps).join()) {
    throw new Error("the prepared ptau's contributions differ from the transcript");
  }
  const file = await fileRef(dir, target);
  t.phase1.steps.push({ kind: 'prepare', file, at: now() });
  t.phase1.final = file;
  writeTranscript(dir, t);
}

// ---------------------------------------------------------------- phase 2

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: PACKAGE_ROOT, encoding: 'utf8' }).trim();
}

/** Compiles the circuit with the pinned circom and starts its phase 2 from the final phase-1 file. */
export async function phase2New(dir: string, source: string): Promise<string> {
  const t = readTranscript(dir);
  if (!t.phase1.final) throw new Error('phase 1 is not final yet');
  const ptau = await checkFile(dir, t.phase1.final);
  const name = basename(source, '.circom');
  if (t.phase2[name]) throw new Error(`${name} already has a phase 2 in this ceremony`);
  const compiled = await compileCircuit(
    join(PACKAGE_ROOT, source),
    join(BUILD_DIR, 'ceremony-compile', name),
  );
  const out = join(dir, 'phase2', name);
  mkdirSync(out, { recursive: true });
  copyFileSync(compiled.r1cs, join(out, `${name}.r1cs`));
  copyFileSync(compiled.wasm, join(out, `${name}.wasm`));
  const info = await r1csApi.info(join(out, `${name}.r1cs`));
  const init = join(out, `${name}_${pad(0)}.zkey`);
  // Deterministic from the r1cs and the ptau; verify-all recomputes it.
  await zKey.newZKey(join(out, `${name}.r1cs`), ptau, init);
  t.phase2[name] = {
    source: relative(PACKAGE_ROOT, join(PACKAGE_ROOT, source)).split(sep).join('/'),
    sourceCommit: git(['rev-parse', 'HEAD']),
    sourceDirty: git(['status', '--porcelain', '--', 'circuits']) !== '',
    r1cs: await fileRef(dir, join(out, `${name}.r1cs`)),
    wasm: await fileRef(dir, join(out, `${name}.wasm`)),
    constraints: info.nConstraints,
    publicInputs: info.nPubInputs + info.nOutputs,
    steps: [{ kind: 'init', file: await fileRef(dir, init), at: now() }],
  };
  writeTranscript(dir, t);
  return name;
}

async function verifyZkey(
  dir: string,
  p: Phase2,
  ptau: string,
  zkey: string,
): Promise<{ listed: ListedContribution[]; log: string[] }> {
  const init = await checkFile(dir, p.steps[0]!.file);
  const logger = captureLogger();
  if (!(await zKey.verifyFromInit(init, ptau, zkey, logger)))
    throw new Error(`${zkey} fails zkey verify`);
  return { listed: zkeyContributions(logger.messages), log: logger.messages };
}

export async function phase2Accept(
  dir: string,
  circuit: string,
  options: {
    file: string;
    contributorId: string;
    attestation?: string | undefined;
    receipt?: Receipt | undefined;
  },
): Promise<string> {
  const t = readTranscript(dir);
  assertOpen(t, circuit);
  const p = phase2Of(t, circuit);
  const ptau = await checkFile(dir, t.phase1.final!);
  const { listed: all } = await verifyZkey(dir, p, ptau, options.file);
  const listed = newEntry(all, p.steps);
  if (listed.beacon) throw new Error('the new entry is a beacon, not a contribution');
  const target = join(dir, 'phase2', circuit, `${circuit}_${pad(p.steps.length)}.zkey`);
  copyFileSync(options.file, target);
  const file = await fileRef(dir, target);
  checkReceipt(options.receipt, listed, file.blake2b512);
  p.steps.push({
    kind: 'contribution',
    file,
    contributionHash: listed.hash,
    contributor: contributorOf(listed, options.contributorId, options.attestation),
    ...(options.receipt ? { contributedAt: options.receipt.contributedAt } : {}),
    at: now(),
  });
  writeTranscript(dir, t);
  return listed.hash;
}

export async function phase2Beacon(
  dir: string,
  circuit: string,
  value: { randomness?: string | undefined; signature?: string | undefined },
): Promise<string> {
  const t = readTranscript(dir);
  const p = phase2Of(t, circuit);
  const beacon = resolve(p.beacon, value);
  if (p.steps.at(-1)?.kind !== 'contribution') throw new Error('the beacon is already applied');
  const input = join(dir, head(p.steps).path);
  const target = join(dir, 'phase2', circuit, `${circuit}_final.zkey`);
  const hash = await zKey.beacon(
    input,
    target,
    beaconName(beacon),
    beacon.value,
    beacon.iterationsExp,
  );
  if (!hash) throw new Error('snarkjs rejected the beacon');
  p.steps.push({
    kind: 'beacon',
    file: await fileRef(dir, target),
    contributionHash: toHex(hash),
    beacon,
    at: now(),
  });
  writeTranscript(dir, t);
  return toHex(hash);
}

/**
 * Checks the final key against the r1cs and the phase-1 file from scratch (`zkey verify`), checks its contribution
 * list is exactly the recorded one, and exports the verification key.
 */
export async function phase2Finalize(dir: string, circuit: string): Promise<void> {
  const t = readTranscript(dir);
  const p = phase2Of(t, circuit);
  const last = p.steps.at(-1);
  if (last?.kind !== 'beacon') throw new Error('apply the beacon before finalizing');
  const ptau = await checkFile(dir, t.phase1.final!);
  const r1csPath = await checkFile(dir, p.r1cs);
  const zkey = await checkFile(dir, last.file);
  const logger = captureLogger();
  if (!(await zKey.verifyFromR1cs(r1csPath, ptau, zkey, logger)))
    throw new Error('the final key fails zkey verify');
  const listed = zkeyContributions(logger.messages);
  const recorded = recordedHashes(p.steps);
  if (listed.map((c) => c.hash).join() !== recorded.join())
    throw new Error("the final key's contributions differ from the transcript");
  const vk = await zKey.exportVerificationKey(zkey);
  const vkPath = join(dir, 'phase2', circuit, 'verification_key.json');
  writeFileSync(vkPath, `${JSON.stringify(vk, null, 2)}\n`);
  p.final = last.file;
  p.verificationKey = await fileRef(dir, vkPath);
  p.verifyLog = logger.messages;
  writeTranscript(dir, t);
}
