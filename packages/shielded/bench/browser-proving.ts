/**
 * UNSAFE TEST KEYS. Measures the join-split proof (snarkjs groth16.fullProve: witness from the circuit wasm, then
 * the Groth16 prover) in headless Chromium, single-threaded and with snarkjs's web workers, using the UNSAFE zkey.
 * Each mode runs in a fresh page, so the first proof includes fetching and parsing the 57 MB zkey.
 *
 *   pnpm --filter @moor/shielded bench:browser [runs per mode, default 3]
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { chromium } from '@playwright/test';
import { getAddress, zeroAddress } from 'viem';

import { domainValue, nativeAssetId } from '@moor/circuits';
import type { CircuitInput } from '@moor/circuits';

import {
  MemoryStore,
  Scanner,
  TransactionBuilder,
  deriveShieldedKeys,
  evmChain,
} from '../src/index';
import { unsafeProvingArtifacts } from '../test/e2e/local-chain';

const runs = Number(process.argv[2] ?? 3);
const chain = evmChain(31337n);
const domain = domainValue(1, 31337n, new Uint8Array(32).fill(1));
const feeAsset = nativeAssetId(1, 31337n);

/** A real deposit witness: the builder runs as in the app and hands its input to this capturing prover. */
async function depositInput(): Promise<CircuitInput> {
  const keys = deriveShieldedKeys(new Uint8Array(64).fill(1), chain);
  const scanner = await Scanner.open({
    confirmations: 0n,
    keys,
    domain,
    source: { latestBlock: () => Promise.resolve(0n), events: () => Promise.resolve([]) },
    store: new MemoryStore(),
  });
  let captured: CircuitInput | undefined;
  const builder = new TransactionBuilder({
    keys,
    scanner,
    pool: {
      address: getAddress('0x00000000000000000000000000000000000000aa'),
      chain,
      domain,
      feeAsset,
    },
    prover: {
      prove(input) {
        captured = input;
        return Promise.reject(new Error('captured'));
      },
    },
  });
  await builder.deposit({ token: zeroAddress, amount: 10n ** 18n }).catch(() => undefined);
  if (!captured) throw new Error('no witness was built');
  return captured;
}

const stringify = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(stringify)
    : typeof value === 'bigint'
      ? value.toString()
      : value;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Proving benchmark</title>
<script src="/snarkjs.min.js"></script></head><body><script>
window.prove = async (singleThread) => {
  const input = await (await fetch('/input.json')).json();
  const start = performance.now();
  const { publicSignals } = await snarkjs.groth16.fullProve(input, '/joinsplit.wasm', '/joinsplit.zkey', undefined, undefined, { singleThread });
  return { ms: performance.now() - start, signals: publicSignals.length };
};
</script></body></html>`;

const require = createRequire(import.meta.url);
// require resolves the CommonJS entry, build/main.cjs; the browser bundle sits beside it.
const snarkjsBundle = join(dirname(require.resolve('snarkjs')), 'snarkjs.min.js');
const artifacts = unsafeProvingArtifacts();
const files: Record<string, { body: Buffer | string; type: string }> = {
  '/': { body: PAGE, type: 'text/html' },
  '/snarkjs.min.js': { body: readFileSync(snarkjsBundle), type: 'text/javascript' },
  '/joinsplit.wasm': { body: readFileSync(artifacts.wasm), type: 'application/wasm' },
  '/joinsplit.zkey': { body: readFileSync(artifacts.zkey), type: 'application/octet-stream' },
  '/input.json': {
    body: JSON.stringify(
      Object.fromEntries(Object.entries(await depositInput()).map(([k, v]) => [k, stringify(v)])),
    ),
    type: 'application/json',
  },
};

const server = createServer((request, response) => {
  const file = files[request.url ?? '/'];
  if (!file) return void response.writeHead(404).end();
  response.writeHead(200, { 'content-type': file.type }).end(file.body);
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const browser = await chromium.launch();
try {
  const results: Record<string, number[]> = {};
  let threads = 0;
  for (const singleThread of [true, false]) {
    const page = await browser.newPage();
    await page.goto(url);
    threads = await page.evaluate(() => navigator.hardwareConcurrency);
    const label = singleThread ? 'single-threaded' : 'web workers';
    results[label] = [];
    for (let i = 0; i < runs; i++) {
      const { ms, signals } = await page.evaluate(
        (single) =>
          (
            window as unknown as { prove(s: boolean): Promise<{ ms: number; signals: number }> }
          ).prove(single),
        singleThread,
      );
      if (signals !== 15) throw new Error(`expected 15 public signals, got ${signals}`);
      results[label].push(Math.round(ms));
    }
    await page.close();
  }
  process.stdout.write(
    `${JSON.stringify({ browser: `Chromium ${browser.version()}`, hardwareConcurrency: threads, ms: results }, null, 2)}\n`,
  );
} finally {
  await browser.close();
  server.close();
}
