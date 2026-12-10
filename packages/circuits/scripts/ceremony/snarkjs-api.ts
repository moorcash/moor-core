/**
 * The snarkjs 0.7.6 ceremony functions, typed. `scripts/snarkjs.d.ts` declares only what the build and tests use;
 * the ceremony needs more of the API, so it is typed here instead of widening that file.
 */
import * as snarkjs from 'snarkjs';

export interface Logger {
  info(message: string): void;
  debug(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

interface Curve {
  terminate(): Promise<void>;
}

interface PowersOfTau {
  newAccumulator(curve: Curve, power: number, out: string, logger?: Logger): Promise<unknown>;
  contribute(
    oldPtau: string,
    newPtau: string,
    name: string,
    entropy: string,
    logger?: Logger,
  ): Promise<Uint8Array>;
  beacon(
    oldPtau: string,
    newPtau: string,
    name: string,
    beaconHex: string,
    iterationsExp: number,
    logger?: Logger,
  ): Promise<Uint8Array | false>;
  preparePhase2(oldPtau: string, newPtau: string, logger?: Logger): Promise<unknown>;
  verify(ptau: string, logger?: Logger): Promise<boolean>;
}

interface ZKey {
  newZKey(r1cs: string, ptau: string, zkey: string, logger?: Logger): Promise<unknown>;
  contribute(
    oldZkey: string,
    newZkey: string,
    name: string,
    entropy: string,
    logger?: Logger,
  ): Promise<Uint8Array>;
  beacon(
    oldZkey: string,
    newZkey: string,
    name: string,
    beaconHex: string,
    iterationsExp: number,
    logger?: Logger,
  ): Promise<Uint8Array | false>;
  verifyFromInit(initZkey: string, ptau: string, zkey: string, logger?: Logger): Promise<boolean>;
  verifyFromR1cs(r1cs: string, ptau: string, zkey: string, logger?: Logger): Promise<boolean>;
  exportVerificationKey(zkey: string, logger?: Logger): Promise<unknown>;
}

export const powersOfTau = snarkjs.powersOfTau as unknown as PowersOfTau;
export const zKey = snarkjs.zKey as unknown as ZKey;
export const { groth16, r1cs } = snarkjs;
export type { Groth16Proof } from 'snarkjs';

export const curve = (): Promise<Curve> => snarkjs.curves.getCurveFromName('bls12381');

/** snarkjs keeps a worker pool per curve once touched; stop it so the process can exit. */
export async function releaseCurve(): Promise<void> {
  await (await curve()).terminate();
}

/**
 * A logger that keeps snarkjs's info, warn and error messages, so the ceremony can read the contribution list that
 * `verify` prints and keep the full output for the published record. Debug output (per-chunk progress) is dropped.
 */
export function captureLogger(echo = false): Logger & { messages: string[] } {
  const messages: string[] = [];
  const keep = (level: string) => (message: string) => {
    messages.push(level === 'info' ? message : `${level.toUpperCase()}: ${message}`);
    if (echo || level !== 'info') process.stdout.write(`${message}\n`);
  };
  return {
    messages,
    info: keep('info'),
    warn: keep('warn'),
    error: keep('error'),
    debug: () => {},
  };
}

/** Reverses snarkjs's `formatHash`: a title line, then 4 lines of 4 space-separated 8-digit hex words. */
function hashFrom(message: string): string {
  return message.split('\n').slice(1).join('').replace(/\s+/g, '');
}

export interface ListedContribution {
  /** 1-based position in the file's contribution list. */
  id: number;
  name: string;
  /** BLAKE2b-512, hex: the zkey contribution hash, or the ptau response hash. */
  hash: string;
  beacon?: { value: string; iterationsExp: number };
}

function attachBeacon(list: ListedContribution[], message: string): void {
  const last = list.at(-1);
  if (!last) return;
  const generator = /^Beacon generator: ([0-9a-f]+)$/.exec(message);
  if (generator) last.beacon = { value: generator[1]!, iterationsExp: NaN };
  const exp = /^Beacon iterations Exp: (\d+)$/.exec(message);
  if (exp && last.beacon) last.beacon.iterationsExp = Number(exp[1]);
}

/** The contributions `powersOfTau.verify` printed, oldest first. */
export function ptauContributions(messages: readonly string[]): ListedContribution[] {
  const list: ListedContribution[] = [];
  for (const message of messages) {
    const head = /^Contribution #(\d+): (.*)$/.exec(message);
    if (head) list.push({ id: Number(head[1]), name: head[2]!, hash: '' });
    // snarkjs prints two lines titled "Response Hash:"; the first is the response, the second the previous challenge.
    else if (message.startsWith('Response Hash:') && list.at(-1)?.hash === '') {
      list.at(-1)!.hash = hashFrom(message);
    } else attachBeacon(list, message);
  }
  return list.sort((a, b) => a.id - b.id);
}

/** The contributions `zKey.verifyFrom*` printed, oldest first. */
export function zkeyContributions(messages: readonly string[]): ListedContribution[] {
  const list: ListedContribution[] = [];
  for (const message of messages) {
    const head = /^contribution #(\d+) (.*):\n/.exec(message);
    if (head) list.push({ id: Number(head[1]), name: head[2]!, hash: hashFrom(message) });
    else attachBeacon(list, message);
  }
  return list.sort((a, b) => a.id - b.id);
}

export const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
