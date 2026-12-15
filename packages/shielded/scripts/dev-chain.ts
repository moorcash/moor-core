/**
 * UNSAFE TEST KEYS. A local chain for the MOOR app: Anvil (Prague) on a fixed port with the UNSAFE join-split
 * verifier, a Pool for ETH, a mock USDC and a mock DAI, and 10,000 USDC and 10,000 DAI minted to Anvil's first two
 * accounts. Private Swaps go through a TEST-ONLY router with fixed prices (1 ETH = 3,000 USDC = 3,000 DAI) and a
 * test WETH9 (`deploySwapVenue`), not Uniswap. Also a
 * RelayerRegistry over a mock stake token, with the minimum stake minted to Anvil account 5 so a local relayer can
 * register with it (the app's dev-chain runner starts moor-relayer that way). Prints one JSON line with the addresses
 * and the proving files, then keeps Anvil running until the process is stopped. The Pool, its vaults and the registry
 * run behind proxies only a local Governance with no token can upgrade, as on mainnet before the token (ADR-0046).
 *
 * With MOOR_DEV_FORK set to a Robinhood Chain RPC URL, Anvil forks that chain instead (keeping chain id 31337) and the
 * Pool swaps through a real SwapAdapter over Uniswap's v2, v3 and v4 pools there (ADR-0047): any token with a pool
 * can be swapped into privately, and tokens get their vaults on first use. No DAI and no test router then.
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

import {
  DAI_UNIT,
  ROBINHOOD_UNISWAP,
  USDC_UNIT,
  deployGovernedPool,
  deployGovernedRegistry,
  deploySwapAdapter,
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
/** An RPC URL of Robinhood Chain to fork, or unset for an empty chain. */
const fork = process.env.MOOR_DEV_FORK?.trim() || null;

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

  const forkArgs = fork ? ['--fork-url', fork, '--chain-id', String(foundry.id)] : [];
  const anvil = spawn(
    'anvil',
    ['--hardfork', 'prague', '--port', String(port), '--silent', ...forkArgs],
    {
      stdio: 'ignore',
    },
  );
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

  // A fork first reads the chain head over the network, so it gets longer to come up.
  for (let attempt = 0; !(await listening()); attempt++) {
    if (attempt > (fork ? 600 : 100))
      throw new Error('anvil did not start; is Foundry installed (anvil on PATH)?');
    await new Promise((r) => setTimeout(r, 100));
  }

  const transport = http(rpc);
  const client = createPublicClient({ chain: foundry, transport, pollingInterval: 100 });
  const accounts = await createWalletClient({ chain: foundry, transport }).getAddresses();
  const deployer = createWalletClient({ account: accounts[0]!, chain: foundry, transport });

  const deploy = async (bytecode: Hex): Promise<Address> => {
    const hash = await deployer.deployContract({ abi: [], bytecode });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || !receipt.contractAddress)
      throw new Error('deployment failed');
    return receipt.contractAddress;
  };

  // A fork starts near Robinhood Chain's head: the app scans the pool's logs from here, not from block 0.
  const fromBlock = await client.getBlockNumber();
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
  const venue = fork ? null : await deploySwapVenue((bytecode) => deploy(bytecode), write, usdc);
  const { pool, governance } = await deployGovernedPool(
    (bytecode) => deploy(bytecode),
    deployer.account.address,
    {
      verifier,
      nativeDepositCap: parseEther('100'),
      tokens: venue ? [usdc, venue.dai] : [usdc],
      tokenDepositCaps: venue
        ? [1_000_000n * USDC_UNIT, 1_000_000n * DAI_UNIT]
        : [1_000_000n * USDC_UNIT],
      maxRelayerFee: parseEther('0.01'),
      maxRefund: parseEther('0.001'),
      swapRouter: venue?.router ?? zeroAddress,
      wrappedNative: venue?.weth ?? ROBINHOOD_UNISWAP.weth,
      // No sanctions oracle on the local chain (ADR-0037).
      sanctionsOracle: zeroAddress,
    },
    venue
      ? undefined
      : (g) => deploySwapAdapter((bytecode) => deploy(bytecode), g, ROBINHOOD_UNISWAP),
  );
  const stakeToken = await deploy(forgeBytecode('MockTokens.sol', 'MockERC20'));
  // No stake burn on the local chain: no MOOR/WETH price pool to read (ADR-0043 F3).
  const registry = await deployGovernedRegistry(
    (bytecode) => deploy(bytecode),
    governance,
    stakeToken,
    MIN_STAKE,
    UNSTAKE_DELAY,
  );
  const mint = (token: Address, to: Address, amount: bigint) =>
    write({ address: token, functionName: 'mint', args: [to, amount] });
  for (const to of accounts.slice(0, 2)) {
    await mint(usdc, to, MINTED * USDC_UNIT);
    if (venue) await mint(venue.dai, to, MINTED * DAI_UNIT);
  }
  await mint(stakeToken, accounts[RELAYER_ACCOUNT]!, MIN_STAKE);

  // The app's dev-chain runner reads this one JSON line from stdout to write its env file.
  process.stdout.write(
    `${JSON.stringify({
      rpc,
      chainId: foundry.id,
      fromBlock: fromBlock.toString(),
      pool,
      usdc,
      dai: venue?.dai ?? null,
      weth: venue?.weth ?? ROBINHOOD_UNISWAP.weth,
      swapRouter: venue?.router ?? null,
      // On a fork: Uniswap's quoters, which the app reads routes from (ADR-0047).
      uniswap: venue
        ? null
        : {
            quoter: ROBINHOOD_UNISWAP.quoter,
            v2Router: ROBINHOOD_UNISWAP.v2Router,
            v4Quoter: ROBINHOOD_UNISWAP.v4Quoter,
          },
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
