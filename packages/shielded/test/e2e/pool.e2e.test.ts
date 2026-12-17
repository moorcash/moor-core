/**
 * UNSAFE TEST KEYS. Deposit, private send, withdrawal, a send submitted by another account for a relayer fee, merging
 * and Private Swaps against a real Pool on a local Anvil chain, with real Groth16 proofs from the UNSAFE test key. The
 * swaps go through the TEST-ONLY fixed-price router of PrivateSwapMocks.sol, not Uniswap. Run with
 * `pnpm --filter @moor/shielded test:e2e`.
 */
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  erc20Abi,
  getAddress,
  http,
  parseEther,
  zeroAddress,
} from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { swapFeeOf } from '@moor/circuits';
import { poolAbi, vaultAbi } from '@moor/contracts';

import {
  MemoryStore,
  Scanner,
  TransactionBuilder,
  depositFeeOf,
  deriveShieldedKeys,
  encodeAddress,
  evmChain,
  keyRootFromSignature,
  keyRootTypedData,
  moorFeeOf,
  newPaymentAddress,
  payFollowUps,
  readPoolContext,
  releaseProver,
  rpcEventSource,
  snarkjsProver,
  tokenAssetId,
  verifyKeyRootSignatures,
  walletSubmitter,
} from '../../src/index';
import type { PoolContext, PreparedTransaction, Prover, ShieldedKeys } from '../../src/index';
import {
  DAI_UNIT,
  USDC_UNIT,
  deployGovernedPool,
  deploySwapVenue,
  forgeBuild,
  forgeBytecode,
  mockAbi,
  startAnvil,
  unsafeProvingArtifacts,
} from './local-chain';
import type { Anvil, SwapVenue } from './local-chain';

type Wallet = WalletClient<Transport, Chain, Account>;

const timings: string[] = [];
const gas: string[] = [];
const ONE_HOP = { fees: [3000] };

/** What a deposit of the amount entered puts in the new note: the pool keeps the 0.15% deposit fee. */
const deposited = (entered: bigint) => entered - depositFeeOf(entered);
const ALICE_ETH = deposited(parseEther('2'));
const ALICE_USDC = deposited(1_000n * USDC_UNIT);
/** After sending 250 and 50 USDC and depositing 20 and 30 more. */
const ALICE_USDC_AFTER_MERGE =
  ALICE_USDC - 300n * USDC_UNIT + deposited(20n * USDC_UNIT) + deposited(30n * USDC_UNIT);

let anvil: Anvil;
let client: PublicClient;
let wallets: Wallet[];
let pool: PoolContext;
let usdc: Address;
let venue: SwapVenue;
let prover: Prover;

async function deploy(wallet: Wallet, bytecode: Hex) {
  const hash = await wallet.deployContract({ abi: [], bytecode });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success' || !receipt.contractAddress)
    throw new Error('deployment failed');
  return getAddress(receipt.contractAddress);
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

/** Submits from `wallet` and records the gas the transaction used. */
async function submit(wallet: Wallet, label: string, tx: PreparedTransaction): Promise<Hex> {
  const hash = await walletSubmitter(wallet, client).submit(tx);
  const receipt = await client.getTransactionReceipt({ hash });
  gas.push(`${label}: ${receipt.gasUsed}`);
  return hash;
}

/** The custom error a call reverts with, decoded against the Pool ABI (Error(string) included). */
async function revertOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    const raw =
      error instanceof BaseError
        ? error.walk((e) => typeof (e as { data?: unknown }).data === 'string')
        : undefined;
    const data = (raw as { data?: Hex } | undefined)?.data;
    if (data) {
      // A router revert reaches the caller as Error(string), which decodeErrorResult knows without an ABI entry.
      const decoded = decodeErrorResult({ abi: poolAbi, data }) as {
        errorName: string;
        args?: readonly unknown[];
      };
      return decoded.errorName === 'Error' ? String(decoded.args?.[0]) : decoded.errorName;
    }
    throw error;
  }
  throw new Error('the call did not revert');
}

/** A view call on the Pool or a Vault, by name; the tests state the type they expect back. */
async function read<T>(address: Address, functionName: string, args: unknown[] = []): Promise<T> {
  const readAny = client.readContract as (request: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args: unknown[];
  }) => Promise<unknown>;
  return (await readAny({ address, abi: [...poolAbi, ...vaultAbi], functionName, args })) as T;
}

const tokenBalance = (token: Address, owner: Address) =>
  client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });

describe('shielded pool on a local chain (UNSAFE test keys)', () => {
  let alice: ShieldedKeys;
  let bob: ShieldedKeys;
  let carol: ShieldedKeys;
  let aliceScanner: Scanner;
  let alicePool: TransactionBuilder;
  let aliceWallet: Wallet;
  let usdcAsset: bigint;
  let daiAsset: bigint;

  beforeAll(async () => {
    const artifacts = unsafeProvingArtifacts();
    prover = snarkjsProver(artifacts);
    forgeBuild();
    anvil = await startAnvil();
    const transport = http(anvil.url);
    client = createPublicClient({ chain: foundry, transport, pollingInterval: 100 });
    const accounts = await createWalletClient({ chain: foundry, transport }).getAddresses();
    wallets = accounts
      .slice(0, 5)
      .map((address) => createWalletClient({ account: address, chain: foundry, transport }));

    const deployer = wallets[0]!;
    const verifier = await deploy(
      deployer,
      forgeBytecode('JoinSplitVerifier_UNSAFE_TEST_KEYS.sol', 'JoinSplitVerifier_UNSAFE_TEST_KEYS'),
    );
    usdc = await deploy(deployer, forgeBytecode('MockTokens.sol', 'MockERC20'));
    const write = async (request: {
      address: Address;
      functionName: 'mint' | 'transfer' | 'deposit' | 'setRate';
      args?: readonly unknown[];
      value?: bigint;
    }) => {
      const hash = await deployer.writeContract({ abi: mockAbi, ...request } as never);
      await client.waitForTransactionReceipt({ hash });
    };
    venue = await deploySwapVenue((bytecode) => deploy(deployer, bytecode), write, usdc);
    const { pool: poolAddress } = await deployGovernedPool(
      (bytecode) => deploy(deployer, bytecode),
      deployer.account.address,
      {
        verifier,
        nativeDepositCap: parseEther('100'),
        tokens: [usdc, venue.dai],
        tokenDepositCaps: [1_000_000n * USDC_UNIT, 1_000_000n * DAI_UNIT],
        maxRelayerFee: parseEther('0.01'),
        maxRefund: parseEther('0.001'),
        swapRouter: venue.router,
        wrappedNative: venue.weth,
        sanctionsOracle: zeroAddress,
      },
    );
    pool = await readPoolContext(client, poolAddress);
    expect(pool.wrappedNative).toBe(venue.weth);
    await write({
      address: usdc,
      functionName: 'mint',
      args: [deployer.account.address, 5_000n * USDC_UNIT],
    });

    usdcAsset = tokenAssetId(pool.chain, usdc);
    daiAsset = tokenAssetId(pool.chain, venue.dai);
    aliceWallet = wallets[0]!;
    alice = await signIn(aliceWallet);
    bob = await signIn(wallets[1]!);
    carol = await signIn(wallets[2]!);
    aliceScanner = await scannerFor(alice);
    alicePool = builderFor(alice, aliceScanner);
  });

  afterAll(async () => {
    await releaseProver();
    anvil?.stop();
    if (timings.length) console.warn(`proof + build times:\n  ${timings.join('\n  ')}`);
    if (gas.length) console.warn(`gas used:\n  ${gas.join('\n  ')}`);
  });

  it('runs deposit, private send and withdrawal end to end', async () => {
    const recipient = wallets[3]!.account.address;
    expect(usdcAsset).toBe(await read<bigint>(pool.address, 'assetId', [usdc]));

    // 1. Alice deposits 2 ETH and 1,000 USDC.
    await submit(
      aliceWallet,
      'deposit ETH',
      await timed('deposit ETH', () =>
        alicePool.deposit({ token: zeroAddress, amount: parseEther('2') }),
      ),
    );
    await submit(
      aliceWallet,
      'deposit USDC',
      await timed('deposit USDC', () =>
        alicePool.deposit({ token: usdc, amount: 1_000n * USDC_UNIT }),
      ),
    );
    await aliceScanner.sync();
    expect(aliceScanner.balance(pool.feeAsset)).toBe(ALICE_ETH);
    expect(aliceScanner.balance(usdcAsset)).toBe(ALICE_USDC);

    // 2. Alice sends 250 USDC to a fresh address of Bob's, submitting it herself (dummy fee lane).
    const bobAddress = encodeAddress(newPaymentAddress(bob));
    expect(bobAddress).toMatch(/^moort1/);
    const send = await timed('private send', () =>
      alicePool.send({ to: bobAddress, token: usdc, amount: 250n * USDC_UNIT }),
    );
    expect(send.extData.token).toBe(0n);
    expect(send.fees).toEqual({ moorFee: 0n, relayerFee: 0n, refund: 0n });
    await submit(aliceWallet, 'private send', send);
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(ALICE_USDC - 250n * USDC_UNIT);

    // 3. Bob scans and finds the note.
    const bobScanner = await scannerFor(bob);
    const found = await bobScanner.sync();
    expect(found.found.map((n) => n.note.value)).toEqual([250n * USDC_UNIT]);
    expect(bobScanner.tree.root).toBe(await read<bigint>(pool.address, 'currentRoot'));

    // 4. Bob withdraws 100 USDC (the amount entered) to a 0x address: it receives 100 minus 0.15%.
    const bobPool = builderFor(bob, bobScanner);
    const withdrawal = await timed('withdraw USDC', () =>
      bobPool.withdraw({ recipient, token: usdc, amount: 100n * USDC_UNIT }),
    );
    expect(withdrawal.fees.moorFee).toBe(150_000n);
    expect(withdrawal.fees.moorFee).toBe(moorFeeOf(100n * USDC_UNIT));
    const before = await tokenBalance(usdc, recipient);
    const vault = await read<Address>(pool.address, 'vaultOf', [usdc]);
    const feesBefore = await read<bigint>(vault, 'accruedFees');
    expect(feesBefore).toBe(depositFeeOf(1_000n * USDC_UNIT));
    await submit(wallets[1]!, 'withdraw USDC', withdrawal);
    expect((await tokenBalance(usdc, recipient)) - before).toBe(100n * USDC_UNIT - 150_000n);
    expect((await read<bigint>(vault, 'accruedFees')) - feesBefore).toBe(150_000n);
    await bobScanner.sync();
    expect(bobScanner.balance(usdcAsset)).toBe(150n * USDC_UNIT);

    // 5. Double spend: replaying the withdrawal, or proving a new one from a scanner that has not seen the spend.
    expect(
      await revertOf(
        client.call({ account: wallets[1]!.account, to: withdrawal.to, data: withdrawal.data }),
      ),
    ).toBe('NullifierAlreadySpent');
    const staleScanner = await scannerFor(bob);
    await staleScanner.sync(found.toBlock);
    const stale = await timed('double-spend attempt', () =>
      builderFor(bob, staleScanner).withdraw({ recipient, token: usdc, amount: 100n * USDC_UNIT }),
    );
    expect(stale.nullifiers[0]).toBe(withdrawal.nullifiers[0]);
    expect(
      await revertOf(client.call({ account: wallets[1]!.account, to: stale.to, data: stale.data })),
    ).toBe('NullifierAlreadySpent');
  });

  it('relays a send through another account, which earns the relayer fee from the fee lane', async () => {
    const relayer = wallets[4]!;
    const relayerFee = parseEther('0.002');
    const send = await timed('relayed send', () =>
      alicePool.send({
        to: encodeAddress(newPaymentAddress(carol)),
        token: usdc,
        amount: 50n * USDC_UNIT,
        relay: { relayerFee },
      }),
    );
    const balanceBefore = await client.getBalance({ address: relayer.account.address });
    const hash = await submit(relayer, 'relayed send', send);
    const receipt = await client.getTransactionReceipt({ hash });
    const spentOnGas = receipt.gasUsed * receipt.effectiveGasPrice;
    expect((await client.getBalance({ address: relayer.account.address })) - balanceBefore).toBe(
      relayerFee - spentOnGas,
    );
    await aliceScanner.sync();
    expect(aliceScanner.balance(pool.feeAsset)).toBe(ALICE_ETH - relayerFee);
    const carolScanner = await scannerFor(carol);
    await carolScanner.sync();
    expect(carolScanner.balance(usdcAsset)).toBe(50n * USDC_UNIT);
  });

  it('merges three notes so a payment fits in one transaction', async () => {
    // Alice holds about 700 USDC in one note; two small deposits make three notes.
    for (const amount of [20n, 30n]) {
      await submit(
        aliceWallet,
        'deposit USDC',
        await alicePool.deposit({ token: usdc, amount: amount * USDC_UNIT }),
      );
    }
    await aliceScanner.sync();
    const amount = 740n * USDC_UNIT;
    // Three notes from three deposits carry three labels, so spending them together mixes the labels (ADR-0034).
    expect(alicePool.planSend({ token: usdc, amount })).toEqual({
      notes: 3,
      merges: 1,
      mixesLabels: true,
    });
    await submit(
      aliceWallet,
      'merge',
      await timed('merge', () => alicePool.merge({ token: usdc, amount })),
    );
    await aliceScanner.sync();
    // The large note and the merged note still come from different deposits.
    expect(alicePool.planSend({ token: usdc, amount })).toEqual({
      notes: 2,
      merges: 0,
      mixesLabels: true,
    });
    expect(aliceScanner.balance(usdcAsset)).toBe(ALICE_USDC_AFTER_MERGE);
  });

  it('swaps USDC for DAI: fee accrued in the USDC vault, output and surplus credited as notes', async () => {
    const usdcVault = await read<Address>(pool.address, 'vaultOf', [usdc]);
    const daiVault = await read<Address>(pool.address, 'vaultOf', [venue.dai]);
    const feesBefore = await read<bigint>(usdcVault, 'accruedFees');
    const amount = 100n * USDC_UNIT;
    const fee = swapFeeOf(amount);
    const minOut = 99n * DAI_UNIT;
    const swap = await timed('swap USDC to DAI', () =>
      alicePool.swap({ tokenIn: usdc, tokenOut: venue.dai, amount, minOut, route: ONE_HOP }),
    );
    expect(swap.fees.moorFee).toBe(fee);
    await submit(aliceWallet, 'swap USDC to DAI (surplus)', swap);

    const amountOut = (amount - fee) * 10n ** 12n;
    expect((await read<bigint>(usdcVault, 'accruedFees')) - feesBefore).toBe(fee);
    expect(await read<bigint>(daiVault, 'backed')).toBe(amountOut);
    expect(await tokenBalance(venue.dai, daiVault)).toBe(amountOut);
    await aliceScanner.sync();
    expect(aliceScanner.balance(daiAsset)).toBe(amountOut);
    expect(aliceScanner.balance(usdcAsset)).toBe(ALICE_USDC_AFTER_MERGE - amount);
    const record = aliceScanner.swaps().at(-1)!;
    expect(record).toMatchObject({
      tokenIn: usdc,
      tokenOut: venue.dai,
      amountOut,
      minOut,
      swapFee: fee,
      kept: amountOut,
    });
    expect(aliceScanner.notes().some((n) => n.note.value === amountOut - minOut)).toBe(true);
    expect(aliceScanner.tree.root).toBe(await read<bigint>(pool.address, 'currentRoot'));
  });

  it('swaps the native coin for USDC and USDC back to the native coin', async () => {
    const nativeVault = await read<Address>(pool.address, 'nativeVault');
    const ethBefore = aliceScanner.balance(pool.feeAsset);
    const usdcBefore = aliceScanner.balance(usdcAsset);

    const amount = parseEther('0.5');
    const fee = swapFeeOf(amount);
    const usdcOut = ((amount - fee) * 3_000n * USDC_UNIT) / 10n ** 18n;
    const toUsdc = await timed('swap ETH to USDC', () =>
      alicePool.swap({
        tokenIn: zeroAddress,
        tokenOut: usdc,
        amount,
        minOut: usdcOut,
        route: ONE_HOP,
      }),
    );
    await submit(aliceWallet, 'swap ETH to USDC (no surplus)', toUsdc);
    expect(await read<bigint>(nativeVault, 'accruedFees')).toBeGreaterThanOrEqual(fee);
    expect(await tokenBalance(venue.weth, nativeVault)).toBe(0n);
    await aliceScanner.sync();
    expect(aliceScanner.balance(pool.feeAsset)).toBe(ethBefore - amount);
    expect(aliceScanner.balance(usdcAsset)).toBe(usdcBefore + usdcOut);

    const back = 300n * USDC_UNIT;
    const ethOut = ((back - swapFeeOf(back)) * 10n ** 18n) / (3_000n * USDC_UNIT);
    const toEth = await timed('swap USDC to ETH', () =>
      alicePool.swap({
        tokenIn: usdc,
        tokenOut: zeroAddress,
        amount: back,
        minOut: ethOut - 10n ** 12n,
        route: ONE_HOP,
      }),
    );
    await submit(aliceWallet, 'swap USDC to ETH (surplus)', toEth);
    await aliceScanner.sync();
    expect(aliceScanner.balance(pool.feeAsset)).toBe(ethBefore - amount + ethOut);
    expect(aliceScanner.balance(usdcAsset)).toBe(usdcBefore + usdcOut - back);
    expect(aliceScanner.swaps().at(-1)).toMatchObject({
      tokenOut: zeroAddress,
      amountOut: ethOut,
      kept: ethOut,
    });
  });

  it('pays three recipients inside one swap', async () => {
    const usdcBefore = aliceScanner.balance(usdcAsset);
    const daiBefore = aliceScanner.balance(daiAsset);
    // Exactly one note's value, so there is no USDC change and all four output slots can hold DAI notes.
    const amount = aliceScanner
      .notes()
      .filter((n) => n.note.assetId === usdcAsset)
      .reduce((max, n) => (n.note.value > max ? n.note.value : max), 0n);
    const minOut = 50n * DAI_UNIT;
    const recipients = [
      { to: encodeAddress(newPaymentAddress(bob)), amount: 10n * DAI_UNIT },
      { to: encodeAddress(newPaymentAddress(carol)), amount: 15n * DAI_UNIT },
      { to: encodeAddress(newPaymentAddress(bob)), amount: 5n * DAI_UNIT },
    ];
    const plan = alicePool.planSwap({
      tokenIn: usdc,
      tokenOut: venue.dai,
      amount,
      minOut,
      route: ONE_HOP,
      recipients,
    });
    expect(plan).toMatchObject({ change: 0n, ownOut: 20n * DAI_UNIT, followUpSends: 0 });
    const swap = await timed('swap with 3 recipients', () =>
      alicePool.swap({
        tokenIn: usdc,
        tokenOut: venue.dai,
        amount,
        minOut,
        route: ONE_HOP,
        recipients,
      }),
    );
    expect(swap.swap!.recipients).toHaveLength(3);
    await submit(aliceWallet, 'swap with 3 recipients', swap);

    const bobScanner = await scannerFor(bob);
    await bobScanner.sync();
    const carolScanner = await scannerFor(carol);
    await carolScanner.sync();
    expect(bobScanner.balance(daiAsset)).toBe(15n * DAI_UNIT);
    expect(carolScanner.balance(daiAsset)).toBe(15n * DAI_UNIT);
    await aliceScanner.sync();
    const amountOut = (amount - swapFeeOf(amount)) * 10n ** 12n;
    expect(aliceScanner.balance(usdcAsset)).toBe(usdcBefore - amount);
    expect(aliceScanner.balance(daiAsset)).toBe(daiBefore + amountOut - 30n * DAI_UNIT);
    const record = aliceScanner.swaps().at(-1)!;
    expect(
      aliceScanner
        .sent()
        .filter((p) => p.swap === record.position)
        .map((p) => p.value)
        .sort(),
    ).toEqual([5n, 10n, 15n].map((v) => v * DAI_UNIT).sort());
  });

  it('pays recipients beyond the slots by follow-up sends right after the swap', async () => {
    await submit(
      aliceWallet,
      'deposit USDC',
      await alicePool.deposit({ token: usdc, amount: 400n * USDC_UNIT }),
    );
    await aliceScanner.sync();
    const daiBefore = aliceScanner.balance(daiAsset);
    const amount = 100n * USDC_UNIT; // leaves USDC change: three output slots
    const minOut = 90n * DAI_UNIT;
    const recipients = [1n, 2n, 3n, 4n, 5n].map((n) => ({
      to: encodeAddress(newPaymentAddress(n % 2n === 0n ? carol : bob)),
      amount: n * DAI_UNIT,
    }));
    const swap = await timed('swap with 5 recipients', () =>
      alicePool.swap({
        tokenIn: usdc,
        tokenOut: venue.dai,
        amount,
        minOut,
        route: ONE_HOP,
        recipients,
      }),
    );
    expect(swap.swap!.recipients.map((p) => p.amount)).toEqual([1n, 2n].map((n) => n * DAI_UNIT));
    expect(swap.swap!.followUps.map((p) => p.amount)).toEqual(
      [3n, 4n, 5n].map((n) => n * DAI_UNIT),
    );
    await submit(aliceWallet, 'swap with 5 recipients', swap);
    const record = await timed('follow-up send', () =>
      payFollowUps({
        builder: alicePool,
        scanner: aliceScanner,
        swap,
        pollMs: 50,
        submit: async (prepare) =>
          submit(aliceWallet, 'follow-up send (3 recipients)', await prepare()),
      }),
    );

    const amountOut = (amount - swapFeeOf(amount)) * 10n ** 12n;
    expect(aliceScanner.balance(daiAsset)).toBe(daiBefore + amountOut - 15n * DAI_UNIT);
    const tagged = aliceScanner.sent().filter((p) => p.swap === record.position);
    const byValue = tagged.sort((a, b) => (a.value < b.value ? -1 : 1));
    expect(byValue.map((p) => [p.value / DAI_UNIT, p.followUp ?? false])).toEqual([
      [1n, false],
      [2n, false],
      [3n, true],
      [4n, true],
      [5n, true],
    ]);
    const bobScanner = await scannerFor(bob);
    await bobScanner.sync();
    expect(bobScanner.balance(daiAsset)).toBe((15n + 1n + 3n + 5n) * DAI_UNIT);
  });

  it('reverts the whole swap when the router pays below minOut, leaving the notes spendable', async () => {
    const before = aliceScanner.balance(usdcAsset);
    const amount = 50n * USDC_UNIT;
    const fair = (amount - swapFeeOf(amount)) * 10n ** 12n;
    const swap = await timed('swap below minOut', () =>
      alicePool.swap({
        tokenIn: usdc,
        tokenOut: venue.dai,
        amount,
        minOut: fair + 1n,
        route: ONE_HOP,
      }),
    );
    expect(
      await revertOf(client.call({ account: aliceWallet.account, to: swap.to, data: swap.data })),
    ).toBe('Too little received');
    await expect(walletSubmitter(aliceWallet, client).submit(swap)).rejects.toThrow();
    for (const nf of swap.nullifiers)
      expect(await read<boolean>(pool.address, 'isSpent', [nf])).toBe(false);
    alicePool.release(swap);
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(before);

    const retry = await alicePool.swap({
      tokenIn: usdc,
      tokenOut: venue.dai,
      amount,
      minOut: fair,
      route: ONE_HOP,
    });
    await submit(aliceWallet, 'swap retried at minOut', retry);
    await aliceScanner.sync();
    expect(aliceScanner.balance(usdcAsset)).toBe(before - amount);
  });
});
