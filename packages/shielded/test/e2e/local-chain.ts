import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Hex } from 'viem';

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CIRCUITS = join(PACKAGES, 'circuits');
export const CONTRACTS = join(PACKAGES, 'contracts');

/**
 * UNSAFE TEST KEYS. The wasm and zkey `pnpm --filter @moor/circuits sol:fixtures` builds, the same key the committed
 * JoinSplitVerifier_UNSAFE_TEST_KEYS was generated from. The zkey is named after the r1cs it was set up for.
 */
export function unsafeProvingArtifacts(): { wasm: string; zkey: string } {
  const build = join(CIRCUITS, 'build', 'contracts', 'joinsplit_32');
  const r1cs = join(build, 'joinsplit_32.r1cs');
  const wasm = join(build, 'joinsplit_32_js', 'joinsplit_32.wasm');
  const missing = () =>
    new Error(
      'the UNSAFE join-split proving key is not built; run `pnpm --filter @moor/circuits sol:fixtures` first ' +
        '(about 15 minutes the first time)',
    );
  if (!existsSync(r1cs) || !existsSync(wasm)) throw missing();
  const id = createHash('sha256').update(readFileSync(r1cs)).digest('hex').slice(0, 16);
  const zkey = join(
    CIRCUITS,
    'build',
    'unsafe-test-keys',
    `joinsplit_32_contracts_unsafe_test_${id}.zkey`,
  );
  if (!existsSync(zkey)) throw missing();
  return { wasm, zkey };
}

/** Creation bytecode from the Foundry build, after making sure the build is current. */
export function forgeBytecode(file: string, contract: string): Hex {
  const artifact = JSON.parse(
    readFileSync(join(CONTRACTS, 'out', file, `${contract}.json`), 'utf8'),
  ) as {
    bytecode: { object: Hex };
  };
  return artifact.bytecode.object;
}

export function forgeBuild(): void {
  execFileSync('forge', ['build'], { cwd: CONTRACTS, stdio: 'ignore' });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('no port')),
      );
    });
  });
}

export interface Anvil {
  url: string;
  stop(): void;
}

/** Anvil with Prague, so the EIP-2537 BLS12-381 precompiles the verifier calls exist. */
export async function startAnvil(): Promise<Anvil> {
  const port = await freePort();
  const child: ChildProcess = spawn(
    'anvil',
    ['--hardfork', 'prague', '--port', String(port), '--silent'],
    {
      stdio: 'ignore',
    },
  );
  const stop = () => {
    if (child.exitCode === null) child.kill();
  };
  process.once('exit', stop);
  const url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      if (response.ok) return { url, stop };
    } catch {
      // not listening yet
    }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  stop();
  throw new Error('anvil did not start; is Foundry installed (anvil on PATH)?');
}
