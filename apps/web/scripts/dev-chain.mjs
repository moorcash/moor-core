// Starts the local chain (Anvil with a real MOOR pool on UNSAFE test keys, packages/shielded/scripts/dev-chain.ts) and
// points the dev app at it by writing apps/web/.env.development.local. The file is removed when the chain stops, so no
// dead network lingers in the app. A production build never reads it.
// When moor-relayer sits next to moor-core, it also runs that relayer against the chain with Anvil account 5 as its
// hot wallet, registered and staked in the chain's RelayerRegistry, so private sends and swaps can go through a real
// relayer. MOOR_LOCAL_RELAYERS=2 adds a second, slightly dearer relayer on account 6, so a failover can be tried.
//
// MOOR_DEV_FORK=<Robinhood Chain RPC URL> forks that chain instead, so Private Swaps route through Uniswap's real v2,
// v3 and v4 pools and any token there can be swapped into (ADR-0047). Anvil reads the chain's state as it goes, so
// the RPC must keep recent state: the public node drops it after roughly ten to thirty minutes, after which swaps
// touching storage Anvil has not read yet fail; restart the chain then, or fork an archive node.
//
//   pnpm dev:chain [port]        (MOOR_RELAYER = path to moor-relayer if it is not next to moor-core,
//                                 MOOR_ENV_FILE = where to write the env file instead,
//                                 MOOR_DEV_FORK = an RPC URL to fork)
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bytesToHex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const core = resolve(app, '..', '..');
const relayerDir = resolve(process.env.MOOR_RELAYER ?? join(core, '..', 'moor-relayer'));
const shielded = join(core, 'packages', 'shielded');
const tsx = join(shielded, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const envFile = resolve(process.env.MOOR_ENV_FILE ?? join(app, '.env.development.local'));

/** Anvil's default mnemonic, which every `anvil` start prints: its accounts are public test keys. */
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const anvilKey = (index) =>
  bytesToHex(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }).getHdKey().privateKey);

/**
 * Anvil's accounts 5 and 6. The dev chain mints account 5 the registry's stake; account 6 gets its stake minted here.
 * The second fee stays inside the 1.2x price band, so both are drawn.
 */
const RELAYERS = [
  { key: anvilKey(5), fee: 3_000_000_000_000_000n }, // 0.003 ETH
  {
    key: anvilKey(6),
    fee: 3_500_000_000_000_000n,
    address: '0x976EA74026E726554dB657fA54763abd0C3a0aa9',
  },
];
const RELAYER_COUNT = Math.min(
  Math.max(Number(process.env.MOOR_LOCAL_RELAYERS ?? 1) || 1, 1),
  RELAYERS.length,
);
const RELAYER_MAX_GAS_PRICE = 100_000_000_000n; // 100 gwei

if (!existsSync(tsx)) {
  console.error(`tsx not found in ${shielded}. Run pnpm install at the repository root first.`);
  process.exit(1);
}

/** Progress lines for the developer running the chain. */
const say = (line) => process.stdout.write(`${line}\n`);

const relayers = [];
/** On Windows kill() ends only the direct child and leaves its children running, so take down the whole tree. */
const killTree = (child) => {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32')
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill();
};

const chain = spawn(process.execPath, [tsx, 'scripts/dev-chain.ts', ...process.argv.slice(2)], {
  cwd: shielded,
  stdio: ['ignore', 'pipe', 'inherit'],
  // If this process is killed outright, the chain sees it is gone, stops Anvil and removes the env file. Detached so
  // Windows does not kill the chain together with this process before it can remove that file.
  env: { ...process.env, MOOR_PARENT_PID: String(process.pid), MOOR_REMOVE_ON_EXIT: envFile },
  detached: true,
  windowsHide: true,
});

const cleanUp = () => rmSync(envFile, { force: true });
const stop = () => {
  cleanUp();
  relayers.forEach(killTree);
  killTree(chain);
};
// Covers a normal exit or a crash here; only synchronous work runs in an 'exit' handler.
process.once('exit', stop);
process.once('SIGINT', () => {
  stop();
  process.exit(0);
});
process.once('SIGTERM', () => {
  stop();
  process.exit(0);
});
chain.once('exit', (code) => {
  cleanUp();
  relayers.forEach(killTree);
  process.exit(code ?? 1);
});

const freePort = () =>
  new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });

/** Sends a call from Anvil's unlocked account 0, as the deployer does. */
async function sendFromDeployer(rpcUrl, to, data) {
  const call = async (method, params) => {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = await response.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  };
  const [from] = await call('eth_accounts', []);
  const hash = await call('eth_sendTransaction', [{ from, to, data }]);
  for (let attempt = 0; attempt < 50; attempt++) {
    const receipt = await call('eth_getTransactionReceipt', [hash]);
    if (receipt) {
      if (receipt.status !== '0x1') throw new Error('the call reverted');
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the call was not mined');
}

/** MockERC20.mint(to, amount): the test stake token mints to anyone. */
const mintCall = (to, amount) =>
  `0x40c10f19${to.slice(2).toLowerCase().padStart(64, '0')}${BigInt(amount).toString(16).padStart(64, '0')}`;

/**
 * The reference relayer as an operator runs it, then listed with its own CLI (approve and register with the stake).
 * Returns its URL, or null when moor-relayer is not there or does not come up; the app then sends from the wallet.
 */
async function startRelayer(info, { key, fee, address }) {
  if (!existsSync(join(relayerDir, 'node_modules', 'tsx'))) {
    say(
      `moor-relayer not found at ${relayerDir} (or pnpm install not run there): no local relayer.`,
    );
    return null;
  }
  if (address) {
    try {
      await sendFromDeployer(info.rpc, info.stakeToken, mintCall(address, info.minStake));
    } catch (e) {
      console.error(`Minting the second relayer's stake failed: ${e.message}`);
      return null;
    }
  }
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const id = info.chainId;
  const env = {
    ...process.env,
    RELAYER_CHAINS: String(id),
    [`RELAYER_${id}_RPC_URL`]: info.rpc,
    [`RELAYER_${id}_POOLS`]: info.pool,
    [`RELAYER_${id}_FEE`]: fee.toString(),
    [`RELAYER_${id}_MAX_GAS_PRICE`]: RELAYER_MAX_GAS_PRICE.toString(),
    RELAYER_PRIVATE_KEY: key,
    RELAYER_HOST: '127.0.0.1',
    RELAYER_PORT: String(port),
  };
  const relayer = spawn(process.execPath, ['--import', 'tsx', join('src', 'main.ts')], {
    cwd: relayerDir,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
    windowsHide: true,
  });
  relayers.push(relayer);
  relayer.once('exit', (code) => {
    if (code) console.error(`The local relayer stopped (${code}).`);
  });
  for (let attempt = 0; ; attempt++) {
    try {
      if ((await fetch(`${url}/fees`)).ok) break;
    } catch {
      /* not listening yet */
    }
    if (attempt > 100 || relayer.exitCode !== null) {
      console.error('The local relayer did not start.');
      killTree(relayer);
      return null;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  const registered = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      join('src', 'cli', 'registry.ts'),
      'register',
      '--rpc',
      info.rpc,
      '--registry',
      info.registry,
      '--url',
      url,
      '--amount',
      info.minStake,
    ],
    {
      cwd: relayerDir,
      env: { ...process.env, RELAYER_PRIVATE_KEY: key },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (registered.status !== 0) {
    console.error(
      `Registering the local relayer failed: ${registered.stderr || registered.stdout}`,
    );
    killTree(relayer);
    return null;
  }
  return url;
}

createInterface({ input: chain.stdout }).on('line', async (line) => {
  let info;
  try {
    info = JSON.parse(line);
  } catch {
    say(line);
    return;
  }
  const relayerUrls = [];
  for (const relayer of info.registry ? RELAYERS.slice(0, RELAYER_COUNT) : []) {
    const url = await startRelayer(info, relayer);
    if (url) relayerUrls.push(url);
  }
  writeFileSync(
    envFile,
    [
      '# Written by `pnpm dev:chain` while the local chain runs; removed when it stops.',
      `VITE_MOOR_LOCAL_RPC=${info.rpc}`,
      `VITE_MOOR_LOCAL_CHAIN_ID=${info.chainId}`,
      `VITE_MOOR_POOL_LOCAL=${info.pool}`,
      `VITE_MOOR_LOCAL_FROM_BLOCK=${info.fromBlock ?? 0}`,
      `VITE_MOOR_USDC_LOCAL=${info.usdc}`,
      ...(info.dai ? [`VITE_MOOR_DAI_LOCAL=${info.dai}`] : []),
      // The TEST-ONLY fixed-price router the pool swaps through, and the wrapped native coin it names for ETH.
      ...(info.swapRouter && info.weth
        ? [`VITE_MOOR_SWAP_ROUTER_LOCAL=${info.swapRouter}`, `VITE_MOOR_WETH_LOCAL=${info.weth}`]
        : []),
      // On a fork: the real WETH and Uniswap's quoters, which the app reads routes from.
      ...(info.uniswap
        ? [
            `VITE_MOOR_WETH_LOCAL=${info.weth}`,
            `VITE_MOOR_QUOTER_LOCAL=${info.uniswap.quoter}`,
            `VITE_MOOR_V2_ROUTER_LOCAL=${info.uniswap.v2Router}`,
            `VITE_MOOR_V4_QUOTER_LOCAL=${info.uniswap.v4Quoter}`,
          ]
        : []),
      ...(relayerUrls.length ? [`VITE_MOOR_REGISTRY_LOCAL=${info.registry}`] : []),
      '# Read by the dev server only (no VITE_ prefix): the join-split circuit and its UNSAFE proving key.',
      `MOOR_JOINSPLIT_WASM=${info.wasm}`,
      `MOOR_JOINSPLIT_ZKEY=${info.zkey}`,
      '',
    ].join('\n'),
  );
  say(`Local chain ready at ${info.rpc} (chain ${info.chainId})`);
  say(`  Pool ${info.pool}`);
  say(`  USDC ${info.usdc}`);
  if (info.dai) say(`  DAI  ${info.dai}`);
  if (info.swapRouter) say(`  Test swap router ${info.swapRouter} (fixed prices, not Uniswap)`);
  if (info.uniswap)
    say('  Forked Robinhood Chain: swaps route through Uniswap v2, v3 and v4 there');
  for (const url of relayerUrls) say(`  Relayer ${url}, registered in ${info.registry}`);
  say(
    `Wrote ${envFile}. Start or restart \`pnpm dev\` in apps/web, then pick "Local test chain". Ctrl+C stops the chain.`,
  );
});
