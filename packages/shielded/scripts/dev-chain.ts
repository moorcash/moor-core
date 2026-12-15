/**
 * UNSAFE TEST KEYS. A local chain for the MOOR app: Anvil (Prague) on a fixed port with the UNSAFE join-split
 * verifier, a Pool for ETH, a mock USDC and a mock DAI, and 10,000 USDC and 10,000 DAI minted to Anvil's first two
 * accounts. Private Swaps go through a TEST-ONLY router with fixed prices (1 ETH = 3,000 USDC = 3,000 DAI) and a
 * test WETH9 (`deploySwapVenue`), not Uniswap. Also a
 * RelayerRegistry over a mock stake token, with the minimum stake minted to Anvil account 5 so a local relayer can
 * register with it (the app's dev-chain runner starts moor-relayer that way). Prints one JSON line with the addresses
 * and the proving files, then keeps Anvil running until the process is stopped.
 *
 *   tsx scripts/dev-chain.ts [port, default 8545]
 *
 * Anvil starts from an empty state every time, so the same deployer nonces give the same addresses on every run.
 */
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';

import { createPublicClient, createWalletClient, http, parseEther, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { foundry } from 'viem/chains';

import { poolAbi, relayerRegistryAbi } from '@moor/contracts';

import {
  DAI_UNIT,
  USDC_UNIT,
  deploySwapVenue,
  forgeBuild,
  forgeBytecode,
  mockAbi,
  unsafeProvingArtifacts,
} from '../test/e2e/local-chain';

const MINTED = 10_000n;
const MIN_STAKE = 100n * 10n ** 18n;
const UNSTAKE_DELAY = 7n * 24n * 3600n;
/** Anvil account 5: the local relayer's hot wallet, which registers and stakes. */
const RELAYER_ACCOUNT = 5;
const port = Number(process.argv[2] ?? 8545);
const rpc = `http://127.0.0.1:${port}`;

async function listening(): Promise<boolean> {
  try {
    const response = await fetch(rpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function main() {
  const proving = unsafeProvingArtifacts();
  if (await listening())
    throw new Error(`something already answers on ${rpc}; stop it or pass another port`);
  forgeBuild();

  const anvil = spawn('anvil', ['--hardfork', 'prague', '--port', String(port), '--silent'], {
    stdio: 'ignore',
  });
  const stop = () => {
    if (anvil.exitCode === null) anvil.kill();
  };
  process.once('exit', stop);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      stop();
      process.exit(0);
    });
  }
  // Set by the app's `npm run dev:chain` to its own PID. If that parent is killed outright it never cleans up, so
  // this side notices it is gone, stops Anvil and removes the env file it wrote (MOOR_REMOVE_ON_EXIT), which would
  // otherwise point the app at a dead chain.
  const parent = Number(process.env.MOOR_PARENT_PID);
  if (parent) {
    setInterval(() => {
      try {
        process.kill(parent, 0);
      } catch {
        if (process.env.MOOR_REMOVE_ON_EXIT)
          rmSync(process.env.MOOR_REMOVE_ON_EXIT, { force: true });
        process.exit(0);
      }
    }, 1000).unref();
  }
  anvil.once('exit', (code) => {
    console.error(`anvil exited (${code})`);
    process.exit(1);
  });

  for (let attempt = 0; !(await listening()); attempt++) {
    if (attempt > 100)
      throw new Error('anvil did not start; is Foundry installed (anvil on PATH)?');
    await new Promise((r) => setTimeout(r, 100));
  }

  const transport = http(rpc);
  const client = createPublicClient({ chain: foundry, transport, pollingInterval: 100 });
  const accounts = await createWalletClient({ chain: foundry, transport }).getAddresses();
  const deployer = createWalletClient({ account: accounts[0]!, chain: foundry, transport });

  const deploy = async (
    bytecode: Hex,
    constructor?: readonly unknown[],
    abi: typeof poolAbi | typeof relayerRegistryAbi = poolAbi,
  ): Promise<Address> => {
    const hash = await deployer.deployContract({
      abi: constructor ? abi : [],
      bytecode,
      args: (constructor ?? []) as never,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || !receipt.contractAddress)
      throw new Error('deployment failed');
    return receipt.contractAddress;
  };

  const verifier = await deploy(
    forgeBytecode('JoinSplitVerifier_UNSAFE_TEST_KEYS.sol', 'JoinSplitVerifier_UNSAFE_TEST_KEYS'),
  );
  const usdc = await deploy(forgeBytecode('MockTokens.sol', 'MockERC20'));
  const write = async (request: {
    address: Address;
    functionName: 'mint' | 'transfer' | 'deposit' | 'setRate';
    args?: readonly unknown[];
    value?: bigint;
  }) => {
    const hash = await deployer.writeContract({ abi: mockAbi, ...request } as never);
    await client.waitForTransactionReceipt({ hash });
  };
  const venue = await deploySwapVenue((bytecode) => deploy(bytecode), write, usdc);
  const pool = await deploy(forgeBytecode('Pool.sol', 'Pool'), [
    verifier,
    parseEther('100'),
    [usdc, venue.dai],
    [1_000_000n * USDC_UNIT, 1_000_000n * DAI_UNIT],
    parseEther('0.01'),
    parseEther('0.001'),
    venue.router,
    venue.weth,
    // No sanctions oracle on the local chain (ADR-0037).
    zeroAddress,
  ]);
  const stakeToken = await deploy(forgeBytecode('MockTokens.sol', 'MockERC20'));
  const registry = await deploy(
    forgeBytecode('RelayerRegistry.sol', 'RelayerRegistry'),
    [
      stakeToken,
      MIN_STAKE,
      UNSTAKE_DELAY,
      // No stake burn on the local chain: no MOOR/WETH price pool to read (ADR-0043 F3).
      { priceOracle: zeroAddress, wrappedNative: zeroAddress, burnBps: 0, twapWindow: 0 },
    ],
    relayerRegistryAbi,
  );
  const mint = (token: Address, to: Address, amount: bigint) =>
    write({ address: token, functionName: 'mint', args: [to, amount] });
  for (const to of accounts.slice(0, 2)) {
    await mint(usdc, to, MINTED * USDC_UNIT);
    await mint(venue.dai, to, MINTED * DAI_UNIT);
  }
  await mint(stakeToken, accounts[RELAYER_ACCOUNT]!, MIN_STAKE);

  // The app's dev-chain runner reads this one JSON line from stdout to write its env file.
  process.stdout.write(
    `${JSON.stringify({
      rpc,
      chainId: foundry.id,
      pool,
      usdc,
      dai: venue.dai,
      weth: venue.weth,
      swapRouter: venue.router,
      registry,
      stakeToken,
      minStake: MIN_STAKE.toString(),
      relayerAccount: RELAYER_ACCOUNT,
      wasm: proving.wasm,
      zkey: proving.zkey,
    })}\n`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
