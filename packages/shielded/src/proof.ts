// Pulls in the snarkjs declarations for projects that compile this package from source (moor-relayer does). An
// import cannot do it: the file only declares an ambient module and has nothing to load at run time.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./snarkjs.d.ts" />
import type { CircuitInput } from '@moor/circuits';
import * as snarkjs from 'snarkjs';
import type { Groth16Proof } from 'snarkjs';
import type { Hex } from 'viem';

export type { Groth16Proof };

export interface ProofResult {
  proof: Groth16Proof;
  publicSignals: bigint[];
}

/**
 * Proves one join-split. In the browser the prover runs in the page (ADR-0018 R3: never delegated); the default is
 * snarkjs over the circuit's wasm and zkey, and a test or a worker can supply another.
 */
export interface Prover {
  prove(input: CircuitInput): Promise<ProofResult>;
}

/** URLs or paths (fetched or read by snarkjs), or the bytes already in memory. */
export interface ProvingArtifacts {
  wasm: string | Uint8Array;
  zkey: string | Uint8Array;
}

function source(file: string | Uint8Array) {
  return typeof file === 'string' ? file : { type: 'mem' as const, data: file };
}

function stringify(value: bigint | bigint[] | bigint[][]): unknown {
  return Array.isArray(value) ? value.map((v) => stringify(v)) : value.toString();
}

export function snarkjsProver(
  artifacts: ProvingArtifacts,
  options: { singleThread?: boolean } = {},
): Prover {
  return {
    async prove(input) {
      const { proof, publicSignals } = await snarkjs.groth16.fullProve(
        stringifyInput(input),
        source(artifacts.wasm),
        source(artifacts.zkey),
        undefined,
        undefined,
        { singleThread: options.singleThread ?? false },
      );
      return { proof, publicSignals: publicSignals.map(BigInt) };
    },
  };
}

/** What a proof is busy with, for a progress line: fetching the circuit files, computing the witness, proving. */
export type ProveStage = 'loading' | 'witness' | 'proving';

/**
 * A circuit file as the proving worker gets it: a URL it fetches, or bytes cached under `key`. Bytes travel once
 * (transferred, not copied); later requests name the key only.
 */
export type ArtifactRef = string | { key: string; bytes?: ArrayBuffer };

/** Main thread -> proving worker. */
export interface ProverRequest {
  type: 'prove';
  id: number;
  /** Circuit input with every number as a decimal string. */
  input: Record<string, unknown>;
  wasm: ArtifactRef;
  zkey: ArtifactRef;
  singleThread?: boolean;
}

/** Proving worker -> main thread, for the request with the same id. */
export type ProverResponse =
  | { type: 'progress'; id: number; stage: ProveStage }
  | { type: 'result'; id: number; proof: Groth16Proof; publicSignals: string[] }
  | { type: 'error'; id: number; message: string };

/** The part of a Worker the prover uses; a test can pass any object that behaves the same. */
export interface ProverWorker {
  postMessage(message: ProverRequest, transfer: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: { data: ProverResponse }) => void): void;
  addEventListener(type: 'error', listener: (event: { message?: string }) => void): void;
  terminate(): void;
}

export interface WorkerProver extends Prover {
  /** Stops the worker; pending proofs fail. */
  terminate(): void;
}

/**
 * A prover that runs snarkjs in a worker (proof-worker.ts), so the page stays responsive while it proves. The
 * worker keeps the circuit files after the first proof. The proof is still made on this device (ADR-0018 R3); only
 * the thread changes. Under Vite:
 *
 *   workerProver({
 *     worker: new Worker(new URL('./prover.worker.ts', import.meta.url), { type: 'module' }),
 *     wasm: '/joinsplit.wasm', zkey: '/joinsplit.zkey',
 *   })
 *
 * where prover.worker.ts is `import { serveProver } from '@moor/shielded/proof-worker'; serveProver(self);`.
 */
export function workerProver(options: {
  worker: ProverWorker;
  wasm: string | Uint8Array;
  zkey: string | Uint8Array;
  singleThread?: boolean;
  onProgress?: (stage: ProveStage) => void;
}): WorkerProver {
  const { worker } = options;
  const pending = new Map<
    number,
    { resolve: (r: ProofResult) => void; reject: (e: Error) => void }
  >();
  let nextId = 1;
  let stopped: Error | undefined;
  const sent = new Set<'wasm' | 'zkey'>();

  const failAll = (error: Error) => {
    stopped = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  worker.addEventListener('message', ({ data }) => {
    const call = pending.get(data.id);
    if (!call) return;
    if (data.type === 'progress') {
      options.onProgress?.(data.stage);
      return;
    }
    pending.delete(data.id);
    if (data.type === 'error') call.reject(new Error(data.message));
    else call.resolve({ proof: data.proof, publicSignals: data.publicSignals.map(BigInt) });
  });
  worker.addEventListener('error', (event) => {
    failAll(new Error(`the proving worker failed: ${event.message ?? 'unknown error'}`));
  });

  /** A URL as is; bytes once, as a transferred copy (the caller keeps its own), then by key. */
  const ref = (name: 'wasm' | 'zkey', file: string | Uint8Array, transfer: Transferable[]) => {
    if (typeof file === 'string') return file;
    if (sent.has(name)) return { key: name };
    sent.add(name);
    const bytes = file.slice().buffer;
    transfer.push(bytes);
    return { key: name, bytes };
  };

  return {
    prove(input) {
      if (stopped) return Promise.reject(stopped);
      const id = nextId++;
      const transfer: Transferable[] = [];
      const request: ProverRequest = {
        type: 'prove',
        id,
        input: stringifyInput(input),
        wasm: ref('wasm', options.wasm, transfer),
        zkey: ref('zkey', options.zkey, transfer),
        ...(options.singleThread === undefined ? {} : { singleThread: options.singleThread }),
      };
      return new Promise<ProofResult>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage(request, transfer);
      });
    },
    terminate() {
      worker.terminate();
      failAll(new Error('the proving worker was stopped'));
    },
  };
}

/** The circuit input as snarkjs takes it: every number a decimal string. */
export function stringifyInput(input: CircuitInput): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, stringify(v)]));
}

/** Stops snarkjs's BLS12-381 worker threads, so a Node process can exit after proving. */
export async function releaseProver(): Promise<void> {
  await (await snarkjs.curves.getCurveFromName('bls12381')).terminate();
}

function fp(value: string): string {
  return BigInt(value).toString(16).padStart(128, '0');
}

/**
 * A | B | C in the EIP-2537 encoding the verifier takes (512 bytes): each base-field element as 64 bytes, G2 as
 * x.c0 | x.c1 | y.c0 | y.c1, the order snarkjs already uses for BLS12-381.
 */
export function encodeProof(proof: Groth16Proof): Hex {
  const [b0, b1] = [proof.pi_b[0]!, proof.pi_b[1]!];
  const words = [
    proof.pi_a[0]!,
    proof.pi_a[1]!,
    b0[0]!,
    b0[1]!,
    b1[0]!,
    b1[1]!,
    proof.pi_c[0]!,
    proof.pi_c[1]!,
  ];
  return `0x${words.map(fp).join('')}`;
}
