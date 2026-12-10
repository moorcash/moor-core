import { describe, expect, it } from 'vitest';

import type { CircuitInput } from '@moor/circuits';

import { serveProver } from '../src/proof-worker';
import type { ProveFn } from '../src/proof-worker';
import { workerProver } from '../src/index';
import type { ProveStage, ProverRequest, ProverResponse, ProverWorker } from '../src/index';

/** A worker and its scope wired together in one thread, with structured-clone hops and transfer lists recorded. */
function pair(prove: ProveFn, fetchFile: typeof fetch) {
  const toWorker: ((e: { data: ProverRequest }) => void)[] = [];
  const toPage: ((e: { data: ProverResponse }) => void)[] = [];
  const transfers: Transferable[][] = [];
  let terminated = false;
  serveProver(
    {
      addEventListener: (_type, listener) => toWorker.push(listener),
      postMessage: (message) => {
        const data = structuredClone(message);
        setTimeout(() => toPage.forEach((l) => l({ data })));
      },
    },
    { prove, fetch: fetchFile },
  );
  const worker: ProverWorker = {
    postMessage(message, transfer) {
      transfers.push(transfer);
      const data = structuredClone(message, { transfer });
      setTimeout(() => toWorker.forEach((l) => l({ data })));
    },
    addEventListener(type: 'message' | 'error', listener: never) {
      if (type === 'message') toPage.push(listener);
    },
    terminate: () => (terminated = true),
  };
  return { worker, transfers, terminated: () => terminated };
}

const input = { root: 5n, extDataHash: 9n } as unknown as CircuitInput;
const proof = { pi_a: ['1'], pi_b: [['2']], pi_c: ['3'], protocol: 'groth16', curve: 'bls12381' };

describe('workerProver', () => {
  it('proves in the worker with progress, fetching each file once for every later proof', async () => {
    const fetched: string[] = [];
    const seen: { input: Record<string, unknown>; wasm: number; zkey: number }[] = [];
    const prove: ProveFn = (given, wasm, zkey, { stage }) => {
      seen.push({ input: given, wasm: wasm.length, zkey: zkey.length });
      stage('witness');
      stage('proving');
      return Promise.resolve({ proof, publicSignals: ['11', '12'] });
    };
    const fetchFile = ((url: string) => {
      fetched.push(url);
      return Promise.resolve(new Response(new Uint8Array(url.endsWith('.zkey') ? 7 : 3)));
    }) as typeof fetch;
    const { worker } = pair(prove, fetchFile);
    const stages: ProveStage[] = [];
    const prover = workerProver({
      worker,
      wasm: '/c.wasm',
      zkey: '/c.zkey',
      onProgress: (s) => stages.push(s),
    });

    const [first, second] = await Promise.all([prover.prove(input), prover.prove(input)]);
    expect(first).toEqual({ proof, publicSignals: [11n, 12n] });
    expect(second.publicSignals).toEqual([11n, 12n]);
    expect(fetched).toEqual(['/c.wasm', '/c.zkey']);
    expect(seen).toEqual([
      { input: { root: '5', extDataHash: '9' }, wasm: 3, zkey: 7 },
      { input: { root: '5', extDataHash: '9' }, wasm: 3, zkey: 7 },
    ]);
    expect(stages).toEqual(['loading', 'witness', 'proving', 'loading', 'witness', 'proving']);
  });

  it('transfers bytes once and names them by key afterwards, leaving the caller its copy', async () => {
    const sizes: number[] = [];
    const prove: ProveFn = (_input, wasm, zkey) => {
      sizes.push(wasm.length + zkey.length);
      return Promise.resolve({ proof, publicSignals: [] });
    };
    const { worker, transfers } = pair(prove, () => Promise.reject(new Error('no fetch')));
    const wasm = new Uint8Array(4);
    const zkey = new Uint8Array(6);
    const prover = workerProver({ worker, wasm, zkey });
    await prover.prove(input);
    await prover.prove(input);
    expect(sizes).toEqual([10, 10]);
    expect(transfers.map((t) => t.length)).toEqual([2, 0]);
    expect(wasm.byteLength).toBe(4);
  });

  it('reports a failed proof as an error and a failed fetch is retried on the next proof', async () => {
    let calls = 0;
    const fetchFile = (() => {
      calls++;
      return Promise.resolve(
        calls <= 2 ? new Response('', { status: 404 }) : new Response(new Uint8Array(1)),
      );
    }) as typeof fetch;
    const prove: ProveFn = (given) =>
      given.root === '13'
        ? Promise.reject(new Error('constraint failed'))
        : Promise.resolve({ proof, publicSignals: [] });
    const { worker, terminated } = pair(prove, fetchFile);
    const prover = workerProver({ worker, wasm: '/w', zkey: '/z' });
    await expect(prover.prove(input)).rejects.toThrow(/could not fetch/);
    await expect(prover.prove({ ...input, root: 13n })).rejects.toThrow('constraint failed');
    prover.terminate();
    expect(terminated()).toBe(true);
    await expect(prover.prove(input)).rejects.toThrow(/stopped/);
  });
});
