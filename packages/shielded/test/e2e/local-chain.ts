import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  concatHex,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  zeroAddress,
} from 'viem';
import type { Address, Hex } from 'viem';

import { governanceAbi, poolAbi, relayerRegistryAbi, swapAdapterAbi } from '@moor/contracts';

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

const mockAbi = [
  {
    type: 'function',
    name: 'mint',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'transfer',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'deposit',
    inputs: [],
    outputs: [],
    stateMutability: 'payable',
  },
  {
    type: 'function',
    name: 'setRate',
    inputs: [
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'numerator', type: 'uint256' },
      { name: 'denominator', type: 'uint256' },
    ],
    outputs: [],
    stateMutability: 'nonpayable',
  },
] as const;

export const USDC_UNIT = 1_000_000n;
export const DAI_UNIT = 10n ** 18n;
export const ETH_UNIT = 10n ** 18n;
/** The test-only router's fixed prices: 1 ETH = 3,000 USDC = 3,000 DAI. */
const USD_PER_ETH = 3_000n;

export interface SwapVenue {
  weth: Address;
  router: Address;
  dai: Address;
}

type Deploy = (bytecode: Hex) => Promise<Address>;
type Write = (request: {
  address: Address;
  functionName: 'mint' | 'transfer' | 'deposit' | 'setRate';
  args?: readonly unknown[];
  value?: bigint;
}) => Promise<void>;

/**
 * TEST ONLY. A swap venue for a local chain: the test WETH9 and the test SwapRouter02 of PrivateSwapMocks.sol (a
 * fixed price per pair, paid from its own balance), a second mock token ("DAI", 18 decimals), and the router funded
 * with 1,000,000 USDC, 1,000,000 DAI and 300 WETH. Deploy it before the Pool, which takes the router and WETH.
 */
export async function deploySwapVenue(
  deploy: Deploy,
  write: Write,
  usdc: Address,
): Promise<SwapVenue> {
  const weth = await deploy(forgeBytecode('PrivateSwapMocks.sol', 'MockWETH9'));
  const router = await deploy(forgeBytecode('PrivateSwapMocks.sol', 'MockSwapRouter02'));
  const dai = await deploy(forgeBytecode('MockTokens.sol', 'MockERC20'));
  const rates: [Address, bigint, Address, bigint][] = [
    [usdc, USDC_UNIT, dai, DAI_UNIT],
    [weth, ETH_UNIT, usdc, USD_PER_ETH * USDC_UNIT],
    [weth, ETH_UNIT, dai, USD_PER_ETH * DAI_UNIT],
  ];
  for (const [a, unitA, b, unitB] of rates) {
    await write({ address: router, functionName: 'setRate', args: [a, b, unitB, unitA] });
    await write({ address: router, functionName: 'setRate', args: [b, a, unitA, unitB] });
  }
  await write({ address: usdc, functionName: 'mint', args: [router, 1_000_000n * USDC_UNIT] });
  await write({ address: dai, functionName: 'mint', args: [router, 1_000_000n * DAI_UNIT] });
  await write({ address: weth, functionName: 'deposit', value: 300n * ETH_UNIT });
  await write({ address: weth, functionName: 'transfer', args: [router, 300n * ETH_UNIT] });
  return { weth, router, dai };
}

export { mockAbi };

const proxyAbi = [
  {
    type: 'constructor',
    inputs: [
      { name: 'implementation', type: 'address' },
      { name: '_data', type: 'bytes' },
    ],
    stateMutability: 'payable',
  },
] as const;

/** The Pool's initialization arguments (`Pool.Config`). */
export interface PoolConfig {
  verifier: Address;
  nativeDepositCap: bigint;
  tokens: readonly Address[];
  tokenDepositCaps: readonly bigint[];
  maxRelayerFee: bigint;
  maxRefund: bigint;
  swapRouter: Address;
  wrappedNative: Address;
  sanctionsOracle: Address;
}

/** Creation code followed by address constructor arguments. */
function withArgs(bytecode: Hex, args: Address[]): Hex {
  return concatHex([
    bytecode,
    encodeAbiParameters(
      args.map(() => ({ type: 'address' })),
      args,
    ),
  ]);
}

function proxy(implementation: Address, init: Hex): Hex {
  return encodeDeployData({
    abi: proxyAbi,
    bytecode: forgeBytecode('ERC1967Proxy.sol', 'ERC1967Proxy'),
    args: [implementation, init],
  });
}

/** Uniswap's contracts on Robinhood Chain (ADR-0047), for a dev chain that forks it. Checked on chain 2026-12-16. */
export const ROBINHOOD_UNISWAP = {
  v2Factory: '0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f',
  v3Factory: '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA',
  poolManager: '0x8366a39CC670B4001A1121B8F6A443A643e40951',
  weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  quoter: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
  v2Router: '0x89e5db8b5aa49aa85ac63f691524311aeb649eba',
  v4Quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94',
} as const satisfies Record<string, Address>;

/** A SwapAdapter proxy over Uniswap v2, v3 and v4, upgradeable only by `governance` (ADR-0047). */
export async function deploySwapAdapter(
  deploy: Deploy,
  governance: Address,
  uniswap: { v2Factory: Address; v3Factory: Address; poolManager: Address; weth: Address },
): Promise<Address> {
  const implementation = await deploy(forgeBytecode('SwapAdapter.sol', 'SwapAdapter'));
  const init = encodeFunctionData({
    abi: swapAdapterAbi,
    functionName: 'initialize',
    args: [uniswap.v2Factory, uniswap.v3Factory, uniswap.poolManager, uniswap.weth, governance],
  });
  return deploy(proxy(implementation, init));
}

/**
 * Deploys the Pool as DeployPool.s.sol does (ADR-0046, ADR-0047): a Governance with no token, so nobody can upgrade
 * anything, the Vault implementation behind a beacon Governance owns, the VaultFactory, and a Pool proxy whose
 * initialization has the factory deploy the listed vaults. `routerFor`, when given, deploys the swap router once the
 * governance exists (the SwapAdapter, governed by the same contract) and replaces config.swapRouter.
 */
export async function deployGovernedPool(
  deploy: Deploy,
  tokenSetter: Address,
  config: PoolConfig,
  routerFor?: (governance: Address) => Promise<Address>,
): Promise<{ pool: Address; governance: Address }> {
  const governance = await deploy(
    encodeDeployData({
      abi: governanceAbi,
      bytecode: forgeBytecode('Governance.sol', 'Governance'),
      args: [tokenSetter],
    }),
  );
  if (routerFor) config = { ...config, swapRouter: await routerFor(governance) };
  const vaultImplementation = await deploy(forgeBytecode('Vault.sol', 'Vault'));
  // Every vault is a beacon proxy on one beacon governance owns; the factory deploys them (ADR-0047).
  const beacon = await deploy(
    withArgs(forgeBytecode('UpgradeableBeacon.sol', 'UpgradeableBeacon'), [
      vaultImplementation,
      governance,
    ]),
  );
  const factory = await deploy(
    withArgs(forgeBytecode('VaultFactory.sol', 'VaultFactory'), [beacon]),
  );
  const poolImplementation = await deploy(forgeBytecode('Pool.sol', 'Pool'));
  const init = encodeFunctionData({
    abi: poolAbi,
    functionName: 'initialize',
    args: [config, factory, governance],
  });
  const pool = await deploy(proxy(poolImplementation, init));
  return { pool, governance };
}

/** A RelayerRegistry proxy with no stake burn (no router), upgradeable only by `governance`. */
export async function deployGovernedRegistry(
  deploy: Deploy,
  governance: Address,
  stakeToken: Address,
  minStake: bigint,
  unstakeDelay: bigint,
): Promise<Address> {
  const implementation = await deploy(forgeBytecode('RelayerRegistry.sol', 'RelayerRegistry'));
  const init = encodeFunctionData({
    abi: relayerRegistryAbi,
    functionName: 'initialize',
    args: [
      stakeToken,
      minStake,
      unstakeDelay,
      { priceOracle: zeroAddress, wrappedNative: zeroAddress, burnBps: 0, twapWindow: 0 },
      zeroAddress,
      governance,
    ],
  });
  return deploy(proxy(implementation, init));
}
