// One ceremony contribution (ADR-0040). The randomness is drawn here, mixed into the key and dropped when the worker
// ends: only the new key and its contribution hash are posted back.
import * as snarkjs from 'snarkjs';

export type CeremonyRequest = { key: Uint8Array; name: string; text: string };
export type CeremonyReply = { key: Uint8Array; hash: string } | { error: string };

/** The worker scope, narrowed to what this needs: the page that created the worker is its only correspondent. */
export interface CeremonyScope {
  addEventListener(type: 'message', listener: (event: { data: CeremonyRequest }) => void): void;
  postMessage(message: CeremonyReply, options?: { transfer?: Transferable[] }): void;
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export async function contribute({ key, name, text }: CeremonyRequest) {
  // 64 bytes from the browser's CSPRNG, plus whatever the contributor typed, which can only add to it.
  const entropy = hex(crypto.getRandomValues(new Uint8Array(64))) + text;
  const output: { type: 'mem'; data?: Uint8Array } = { type: 'mem' };
  const hash = await snarkjs.zKey.contribute({ type: 'mem', data: key }, output, name, entropy);
  if (!output.data) throw new Error('snarkjs wrote no key');
  return { key: output.data, hash: hex(hash) };
}

export function serveCeremony(scope: CeremonyScope) {
  scope.addEventListener('message', ({ data }) => {
    contribute(data).then(
      (reply) => scope.postMessage(reply, { transfer: [reply.key.buffer as ArrayBuffer] }),
      (error: unknown) =>
        scope.postMessage({ error: error instanceof Error ? error.message : String(error) }),
    );
  });
}
