// The proving side of workerProver (proof.ts): import this in a worker entry and call serveProver(self).
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./snarkjs.d.ts" />
import * as snarkjs from 'snarkjs';

import type { ArtifactRef, ProveStage, ProverRequest, ProverResponse } from './proof';

/** The part of a worker's global scope this uses; a test passes a stand-in. */
export interface ProverScope {
  addEventListener(type: 'message', listener: (event: { data: ProverRequest }) => void): void;
  postMessage(message: ProverResponse): void;
}

/** One proof from the circuit's bytes; the default runs snarkjs in two steps so progress can name each. */
export type ProveFn = (
  input: Record<string, unknown>,
  wasm: Uint8Array,
  zkey: Uint8Array,
  options: { singleThread?: boolean; stage: (stage: ProveStage) => void },
) => Promise<{ proof: snarkjs.Groth16Proof; publicSignals: string[] }>;

const snarkjsProve: ProveFn = async (input, wasm, zkey, { singleThread, stage }) => {
  const witness: { type: 'mem'; data?: Uint8Array } = { type: 'mem' };
  stage('witness');
  await snarkjs.wtns.calculate(input, { type: 'mem', data: wasm }, witness);
  if (!witness.data) throw new Error('the witness calculator returned nothing');
  stage('proving');
  return snarkjs.groth16.prove(
    { type: 'mem', data: zkey },
    { type: 'mem', data: witness.data },
    undefined,
    { singleThread: singleThread ?? false },
  );
};

/**
 * Answers ProverRequests one at a time. Circuit files are kept for the worker's lifetime, by URL or by the key the
 * page sent bytes under, so only the first proof pays for fetching the 57 MB proving key. A failed fetch is not
 * kept, so the next request tries again.
 */
export function serveProver(
  scope: ProverScope,
  options: { prove?: ProveFn; fetch?: typeof fetch } = {},
): void {
  const prove = options.prove ?? snarkjsProve;
  const fetchFile = options.fetch ?? globalThis.fetch.bind(globalThis);
  const files = new Map<string, Promise<Uint8Array>>();
  let queue: Promise<void> = Promise.resolve();

  const load = (ref: ArtifactRef): Promise<Uint8Array> => {
    const key = typeof ref === 'string' ? `url:${ref}` : `key:${ref.key}`;
    if (typeof ref !== 'string' && ref.bytes)
      files.set(key, Promise.resolve(new Uint8Array(ref.bytes)));
    let file = files.get(key);
    if (!file) {
      if (typeof ref !== 'string') {
        return Promise.reject(new Error(`no bytes were sent for ${ref.key}`));
      }
      file = fetchFile(ref).then(async (res) => {
        if (!res.ok) throw new Error(`could not fetch ${ref} (${res.status})`);
        return new Uint8Array(await res.arrayBuffer());
      });
      file.catch(() => files.delete(key));
      files.set(key, file);
    }
    return file;
  };

  const handle = async (request: ProverRequest) => {
    const { id } = request;
    const post = (message: ProverResponse) => scope.postMessage(message);
    try {
      post({ type: 'progress', id, stage: 'loading' });
      const [wasm, zkey] = await Promise.all([load(request.wasm), load(request.zkey)]);
      const { proof, publicSignals } = await prove(request.input, wasm, zkey, {
        ...(request.singleThread === undefined ? {} : { singleThread: request.singleThread }),
        stage: (stage) => post({ type: 'progress', id, stage }),
      });
      post({ type: 'result', id, proof, publicSignals });
    } catch (error) {
      post({ type: 'error', id, message: error instanceof Error ? error.message : String(error) });
    }
  };

  scope.addEventListener('message', ({ data }) => {
    if (data?.type !== 'prove') return;
    // One proof at a time: snarkjs already uses every core for one, and the files load once.
    queue = queue.then(() => handle(data));
  });
}
