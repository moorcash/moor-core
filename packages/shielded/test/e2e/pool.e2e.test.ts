/**
 * UNSAFE TEST KEYS. Deposit, private send and withdrawal against a real Pool on a local Anvil chain, with real
 * Groth16 proofs from the UNSAFE test key. Run with `pnpm --filter @moor/shielded test:e2e`.
 */
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  erc20Abi,
  http,
  parseEther,
  zeroAddress,
} from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { poolAbi, vaultAbi } from '@moor/contracts';

import {
  MemoryStore,
  Scanner,
  TransactionBuilder,
  deriveShieldedKeys,
  encodeAddress,
  evmChain,
  keyRootFromSignature,
  keyRootTypedData,
  newPaymentAddress,
  readPoolContext,
  releaseProver,
  rpcEventSource,
  snarkjsProver,
  tokenAssetId,
  verifyKeyRootSignatures,
  walletSubmitter,
} from '../../src/index';
import type { PoolContext, Prover, ShieldedKeys } from '../../src/index';
import { forgeBuild, forgeBytecode, startAnvil, unsafeProvingArtifacts } from './local-chain';
import type { Anvil } from './local-chain';

type Wallet = WalletClient<Transport, Chain, Account>;

const USDC_UNIT = 1_000_000n;
const timings: string[] = [];

let anvil: Anvil;
let client: PublicClient;
let wallets: Wallet[];
let pool: PoolContext;
let usdc: Address;
let prover: Prover;

async function deploy(
  wallet: Wallet,
  bytecode: Hex,
  args?: { abi: typeof poolAbi; args: readonly unknown[] },
) {
  const hash = await wallet.deployContract({
    abi: args?.abi ?? [],
    bytecode,
    args: (args?.args ?? []) as never,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success' || !receipt.contractAddress)
    throw new Error('deployment failed');
  return receipt.contractAddress;
}

/** The user flow of the app: sign the key-root message twice, check it, derive the chain's keys. */
async function signIn(wallet: Wallet): Promise<ShieldedKeys> {
  const typed = keyRootTypedData(foundry.id);
  const signatures = [
    await wallet.signTypedData(typed),
    await wallet.signTypedData(typed),
  ] as const;
  await verifyKeyRootSignatures({
    address: wallet.account.address,
    chainId: foundry.id,
    signatures,
  });
  return deriveShieldedKeys(keyRootFromSignature(signatures[0]), evmChain(foundry.id));
}

async function scannerFor(keys: ShieldedKeys): Promise<Scanner> {
  return Scanner.open({
    confirmations: 0n,
    keys,
    domain: pool.domain,
    source: rpcEventSource(client, pool.address),
    store: new MemoryStore(),
  });
}

function builderFor(keys: ShieldedKeys, scanner: Scanner): TransactionBuilder {
  return new TransactionBuilder({ keys, pool, scanner, prover });
}

async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const result = await run();
  timings.push(`${label}: ${((performance.now() - start) / 1000).toFixed(1)} s`);
  return result;
}

/** The custom error a call reverts with, decoded against the Pool ABI. */
async function revertOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    const raw =
      error instanceof BaseError
        ? error.walk((e) => typeof (e as { data?: unknown }).data === 'string')
        : undefined;
    const data = (raw as { data?: Hex } | undefined)?.data;
    if (data) return decodeErrorResult({ abi: poolAbi, data }).errorName;
    throw error;
  }
  throw new Error('the call did not revert');
}

describe('shielded pool on a local chain (UNSAFE test keys)', () => {
  beforeAll(async () => {
    const artifacts = unsafeProvingArtifacts();
    prover = snarkjsProver(artifacts);
    forgeBuild();
    anvil = await startAnvil();
    const transport = http(anvil.url);
    client = createPublicClient({ chain: foundry, transport });
    const accounts = await createWalletClient({ chain: foundry, transport }).getAddresses();
    wallets = accounts
      .slice(0, 4)
      .map((address) => createWalletClient({ account: address, chain: foundry, transport }));

    const deployer = wallets[0]!;
    const verifier = await deploy(
      deployer,
      forgeBytecode('JoinSplitVerifier_UNSAFE_TEST_KEYS.sol', 'JoinSplitVerifier_UNSAFE_TEST_KEYS'),
    );
    usdc = await deploy(deployer, forgeBytecode('MockTokens.sol', 'MockERC20'));
    const poolAddress = await deploy(deployer, forgeBytecode('Pool.sol', 'Pool'), {
      abi: poolAbi,
      args: [
        verifier,
        parseEther('100'),
        [usdc],
        [1_000_000n * USDC_UNIT],
        parseEther('0.01'),
        parseEther('0.001'),
      ],
    });
    pool = await readPoolContext(client, poolAddress);

    const mintAbi = [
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
    ] as const;
    await client.waitForTransactionReceipt({
      hash: await deployer.writeContract({
        address: usdc,
        abi: mintAbi,
        functionName: 'mint',
        args: [deployer.account.address, 5_000n * USDC_UNIT],
      }),
    });
  });

  afterAll(async () => {
    await releaseProver();
    anvil?.stop();
    if (timings.length) console.warn(`proof + build times:\n  ${timings.join('\n  ')}`);
  });

  it('runs deposit, private send and withdrawal end to end', async () => {
    const [aliceWallet, bobWallet, , recipientWallet] = wallets as [Wallet, Wallet, Wallet, Wallet];
    const recipient = recipientWallet.account.address;
    const usdcAsset = tokenAssetId(pool.chain, usdc);
    expect(usdcAsset).toBe(
      await client.readContract({
        address: pool.address,
        abi: poolAbi,
        functionName: 'assetId',
        args: [usdc],
      }),
    );

    const alice = await signIn(aliceWallet);
    const bob = await signIn(bobWallet);
    const aliceScanner = await scannerFor(alice);
    const alicePool = builderFor(alice, aliceScanner);
    const aliceSubmit = walletSubmitter(aliceWallet, client);

    // 1. Alice deposits 1 ETH and 1,000 USDC.
    await aliceSubmit.submit(
      await timed('deposit ETH', () =>
        alicePool.deposit({ token: zeroAddress, amount: parseEther('1') }),
      ),
    );
    await aliceSubmit.submit(
      await timed('deposit USDC', () =>
        alicePool.deposit({ token: usdc, amount: 1_000n * USDC_UNIT }),
      ),
    );
    await aliceScanner.sync();
    expect(aliceScanner.balance(pool.feeAsset)).toBe(parseEther('1'));
    expect(aliceScanner.balance(usdcAsset)).toBe(1_000n * USDC_UNIT);

    // 2. Alice sends 250 USDC to a fresh address of Bob's, submitting it herself (dummy fee lane).
    const bobAddress = encodeAddress(newPaymentAddress(bob));
    expect(bobAddress).toMatch(/^moort1/);
    const send = await timed('private send', () =>
      alicePool.send({ to: bobAddress, token: usdc, amount: 250n * USDC_UNIT }),
    );
    expect(send.extData.token).toBe(0n);
    expect(send.fees).toEqual({ moorFee: 0n, feeLaneMoorFee: 0n, relayerFee: 0n, refund: 0n });
    await aliceSubmit.submit(send);
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(750n * USDC_UNIT);

    // 3. Bob scans and finds the note.
    const bobScanner = await scannerFor(bob);
    const found = await bobScanner.sync();
    expect(found.found.map((n) => n.note.value)).toEqual([250n * USDC_UNIT]);
    expect(bobScanner.balance(usdcAsset)).toBe(250n * USDC_UNIT);
    expect(bobScanner.tree.root).toBe(
      await client.readContract({
        address: pool.address,
        abi: poolAbi,
        functionName: 'currentRoot',
      }),
    );

    // 4. Bob withdraws 100 USDC (the amount entered) to a 0x address: it receives 100 minus 0.10%.
    const bobPool = builderFor(bob, bobScanner);
    const withdrawal = await timed('withdraw USDC', () =>
      bobPool.withdraw({ recipient, token: usdc, amount: 100n * USDC_UNIT }),
    );
    expect(withdrawal.fees.moorFee).toBe(100_000n);
    const before = await client.readContract({
      address: usdc,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [recipient],
    });
    await walletSubmitter(bobWallet, client).submit(withdrawal);
    const after = await client.readContract({
      address: usdc,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [recipient],
    });
    expect(after - before).toBe(100n * USDC_UNIT - 100_000n);

    const vault = await client.readContract({
      address: pool.address,
      abi: poolAbi,
      functionName: 'vaultOf',
      args: [usdc],
    });
    expect(
      await client.readContract({ address: vault, abi: vaultAbi, functionName: 'accruedFees' }),
    ).toBe(100_000n);

    await bobScanner.sync();
    expect(bobScanner.balance(usdcAsset)).toBe(150n * USDC_UNIT);

    // 5. Double spend: replaying the withdrawal, or proving a new one from a scanner that has not seen the spend.
    expect(
      await revertOf(
        client.call({ account: bobWallet.account, to: withdrawal.to, data: withdrawal.data }),
      ),
    ).toBe('NullifierAlreadySpent');
    const staleScanner = await scannerFor(bob);
    await staleScanner.sync(found.toBlock);
    const stale = await timed('double-spend attempt', () =>
      builderFor(bob, staleScanner).withdraw({ recipient, token: usdc, amount: 100n * USDC_UNIT }),
    );
    expect(stale.nullifiers[0]).toBe(withdrawal.nullifiers[0]);
    expect(
      await revertOf(client.call({ account: bobWallet.account, to: stale.to, data: stale.data })),
    ).toBe('NullifierAlreadySpent');
    await expect(walletSubmitter(bobWallet, client).submit(stale)).rejects.toThrow();

    // Bob's activity changes nothing in Alice's view.
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(750n * USDC_UNIT);
    expect(aliceScanner.balance(pool.feeAsset)).toBe(parseEther('1'));
  });
});
