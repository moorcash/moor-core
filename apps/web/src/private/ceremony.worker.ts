// The ceremony contribution (ADR-0040), off the page's thread. The randomness is drawn here, mixed into the key and
// dropped when the worker ends: only the new key and its contribution hash leave this worker.
import * as snarkjs from 'snarkjs';

type Request = { key: Uint8Array; name: string; text: string };

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

self.onmessage = async (event: MessageEvent<Request>) => {
  try {
    const { key, name, text } = event.data;
    // 64 bytes from the browser's CSPRNG, plus whatever the contributor typed, which can only add to it.
    const entropy = hex(crypto.getRandomValues(new Uint8Array(64))) + text;
    const input = { type: 'mem' as const, data: key };
    const output: { type: 'mem'; data?: Uint8Array } = { type: 'mem' };
    const hash = await snarkjs.zKey.contribute(input, output, name, entropy);
    if (!output.data) throw new Error('snarkjs wrote no key');
    self.postMessage({ key: output.data, hash: hex(hash) }, { transfer: [output.data.buffer] });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
