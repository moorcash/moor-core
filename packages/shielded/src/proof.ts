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
        Object.fromEntries(Object.entries(input).map(([k, v]) => [k, stringify(v)])),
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
