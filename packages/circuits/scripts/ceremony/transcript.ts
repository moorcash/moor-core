/**
 * The ceremony record: one directory per setup (per crypto_version), holding every intermediate file and
 * `transcript.json`, the attestation file anyone re-checks with `verify-all`.
 *
 *   <dir>/transcript.json
 *   <dir>/phase1/pot_0000.ptau ... pot_NNNN.ptau, pot_final.ptau (prepared for phase 2)
 *   <dir>/phase2/<circuit>/<circuit>.r1cs, <circuit>.wasm, <circuit>_0000.zkey ... <circuit>_final.zkey,
 *                          verification_key.json, <Contract>.sol (dry runs only)
 *
 * Paths inside the transcript are relative to the directory, with forward slashes, so the directory can be published
 * and checked anywhere.
 */
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';

export const TRANSCRIPT_FORMAT = 'moor-trusted-setup/v1';

export interface FileRef {
  path: string;
  bytes: number;
  blake2b512: string;
  sha256: string;
}

export interface Contributor {
  /** Who the coordinator says contributed: a public handle the contributor also uses to publish their hash. */
  id: string;
  /** The name the contributor wrote into the file. */
  name: string;
  /** Where the contributor published their contribution hash, when known. */
  attestation?: string;
}

/** A beacon is announced before it exists, then applied once its value is public. */
export interface BeaconAnnouncement {
  source: 'drand-quicknet' | 'test';
  /** drand round number; absent for the test beacon. */
  round?: number;
  /** drand chain hash, pinning which network the round comes from. */
  chainHash?: string;
  /** When the value becomes public. A beacon must be announced before this time and after the last contribution. */
  emitsAt: string;
  announcedAt: string;
  iterationsExp: number;
}

export interface BeaconRecord extends BeaconAnnouncement {
  /** The hex value fed to snarkjs: the drand round's `randomness`. */
  value: string;
  /** The drand round's BLS signature; `randomness` is its SHA-256, and anyone can check the signature with drand. */
  signature?: string;
}

export type Step =
  | { kind: 'init'; file: FileRef; at: string }
  | { kind: 'import'; file: FileRef; origin: string; at: string }
  | {
      kind: 'contribution';
      file: FileRef;
      /** BLAKE2b-512 as snarkjs prints it: the zkey contribution hash, or the ptau response hash. */
      contributionHash: string;
      contributor: Contributor;
      /** When the contributor says they contributed (their receipt); `at` is when the coordinator accepted it. */
      contributedAt?: string;
      at: string;
    }
  | { kind: 'beacon'; file: FileRef; contributionHash: string; beacon: BeaconRecord; at: string }
  | { kind: 'prepare'; file: FileRef; at: string };

export interface Phase1 {
  power: number;
  /** `moor`: MOOR's own phase 1 from `powersoftau new`. `import`: a public ptau, pinned by hash. */
  origin: 'moor' | 'import';
  steps: Step[];
  beacon?: BeaconAnnouncement;
  /** The phase-2-ready ptau every circuit's phase 2 starts from. */
  final?: FileRef;
}

export interface Phase2 {
  /** Circuit source, relative to the package root. */
  source: string;
  /** git commit of the source and whether the tree had uncommitted changes when it was compiled. */
  sourceCommit: string;
  sourceDirty: boolean;
  r1cs: FileRef;
  wasm: FileRef;
  constraints: number;
  publicInputs: number;
  steps: Step[];
  beacon?: BeaconAnnouncement;
  final?: FileRef;
  verificationKey?: FileRef;
  verifier?: { contract: string; source: string; path: string; sha256: string };
  /** The full `zkey verify` output for the final key, published with the manifest. */
  verifyLog?: string[];
}

export interface Transcript {
  format: typeof TRANSCRIPT_FORMAT;
  label: string;
  /** A dry run uses local test contributors and a test beacon. Nothing from it may ever guard value. */
  dryRun: boolean;
  curve: 'bls12381';
  toolchain: { snarkjs: string; circom: string; node: string };
  createdAt: string;
  phase1: Phase1;
  phase2: Record<string, Phase2>;
}

export const now = (): string => new Date().toISOString();

export function transcriptPath(dir: string): string {
  return join(dir, 'transcript.json');
}

export function readTranscript(dir: string): Transcript {
  const path = transcriptPath(dir);
  if (!existsSync(path)) throw new Error(`no ceremony at ${dir}: ${path} is missing`);
  const transcript = JSON.parse(readFileSync(path, 'utf8')) as Omit<Transcript, 'format'> & {
    format: unknown;
  };
  if (transcript.format !== TRANSCRIPT_FORMAT) {
    throw new Error(
      `${path}: expected format ${TRANSCRIPT_FORMAT}, got ${String(transcript.format)}`,
    );
  }
  return transcript as Transcript;
}

/** Written under a temporary name and renamed, so an interrupted write never leaves a half transcript. */
export function writeTranscript(dir: string, transcript: Transcript): void {
  const path = transcriptPath(dir);
  writeFileSync(`${path}.partial`, `${JSON.stringify(transcript, null, 2)}\n`);
  renameSync(`${path}.partial`, path);
}

async function digest(path: string, algorithm: 'blake2b512' | 'sha256'): Promise<string> {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function fileRef(dir: string, path: string): Promise<FileRef> {
  return {
    path: relative(dir, path).split(sep).join('/'),
    bytes: statSync(path).size,
    blake2b512: await digest(path, 'blake2b512'),
    sha256: await digest(path, 'sha256'),
  };
}

/** Throws unless the file on disk is the one the transcript recorded. */
export async function checkFile(dir: string, ref: FileRef): Promise<string> {
  const path = join(dir, ref.path);
  if (!existsSync(path)) throw new Error(`${ref.path} is missing`);
  const actual = await fileRef(dir, path);
  if (
    actual.blake2b512 !== ref.blake2b512 ||
    actual.sha256 !== ref.sha256 ||
    actual.bytes !== ref.bytes
  ) {
    throw new Error(`${ref.path} does not match the transcript (blake2b-512 ${actual.blake2b512})`);
  }
  return path;
}

/** The newest file of a step list: what the next contributor starts from. */
export function head(steps: readonly Step[]): FileRef {
  const last = steps.at(-1);
  if (!last) throw new Error('the ceremony has not started');
  return last.file;
}

/** The contribution and beacon hashes recorded so far, oldest first; these must prefix any later file's list. */
export function recordedHashes(steps: readonly Step[]): string[] {
  return steps.flatMap((s) =>
    s.kind === 'contribution' || s.kind === 'beacon' ? [s.contributionHash] : [],
  );
}

export const pad = (n: number): string => String(n).padStart(4, '0');
