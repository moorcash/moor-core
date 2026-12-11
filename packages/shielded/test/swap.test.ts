import { decodeFunctionData, keccak256, zeroAddress } from 'viem';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import {
  FEE_OUTPUT_SLOT,
  MAIN_OUTPUTS,
  feeLaneMoorFeeFor,
  moorFeeOnTop,
  swapDataHash,
  swapFeeOf,
} from '@moor/circuits';
import type { CircuitInput } from '@moor/circuits';
import { poolAbi } from '@moor/contracts';

import {
  FeeNoteError,
  FollowUpError,
  InsufficientFundsError,
  MemoryStore,
  ScanIntegrityError,
  Scanner,
  TransactionBuilder,
  deriveShieldedKeys,
  encodeAddress,
  newPaymentAddress,
  payFollowUps,
  relayBody,
} from '../src/index';
import type { PoolEvent, PreparedTransaction, Prover, ShieldedKeys } from '../src/index';
import {
  DAI,
  FakeChain,
  USDC,
  WETH,
  chain,
  daiAsset,
  domain,
  feeAsset,
  poolContext,
  stubProver,
  usdcAsset,
} from './fake-chain';

const alice = deriveShieldedKeys(new Uint8Array(64).fill(1), chain);
const bob = deriveShieldedKeys(new Uint8Array(64).fill(2), chain);
const carol = deriveShieldedKeys(new Uint8Array(64).fill(3), chain);
const ETH = 10n ** 18n;
const ONE_HOP = { fees: [3000] };

/** A stub prover that keeps every circuit input it was given. */
function recordingProver(): Prover & { inputs: CircuitInput[] } {
  const inputs: CircuitInput[] = [];
  return {
    inputs,
    prove: (input) => {
      inputs.push(input);
      return stubProver.prove(input);
    },
  };
}

const scannerFor = async (keys: ShieldedKeys, pool: FakeChain) => {
  const scanner = await Scanner.open({
    confirmations: 0n,
    keys,
    domain,
    source: pool,
    store: new MemoryStore(),
  });
  await scanner.sync();
  return scanner;
};

async function setup(notes: [bigint, bigint][]) {
  const pool = new FakeChain();
  pool.fund(alice, notes);
  const scanner = await scannerFor(alice, pool);
  const prover = recordingProver();
  const builder = new TransactionBuilder({ keys: alice, pool: poolContext, scanner, prover });
  return { pool, scanner, builder, prover };
}

/** The main outputs of a proof: value and whether it is in the output asset. */
function mainOutputs(input: CircuitInput) {
  const values = input.outValue as bigint[];
  const selectors = input.outSelector as bigint[];
  return values.slice(0, MAIN_OUTPUTS).map((value, j) => ({ value, out: selectors[j] === 1n }));
}

const addressOf = (keys: ShieldedKeys) => encodeAddress(newPaymentAddress(keys));

describe('private swap builder', () => {
  it('swaps a token for another in one Pool.swap call with the fee, path and swap data bound', async () => {
    const { pool, scanner, builder, prover } = await setup([
      [1_000n, usdcAsset],
      [ETH, feeAsset],
    ]);
    pool.swapRate = [3n, 2n];
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 500n,
      minOut: 700n,
      route: ONE_HOP,
    });
    const fee = swapFeeOf(500n);
    expect(tx.kind).toBe('swap');
    expect(tx.value).toBe(0n);
    expect(tx.extData).toMatchObject({
      recipient: 0n,
      refund: 0n,
      relayerFee: 0n,
      extAmount: -(500n - fee),
      moorFee: fee,
      feeLaneMoorFee: 0n,
      token: BigInt(USDC),
    });
    expect(tx.extData.swapDataHash).toBe(swapDataHash(tx.swap!.data));
    expect(tx.swap!.data.minOut).toBe(700n);
    expect(tx.swap!.data.tokenOut).toBe(BigInt(DAI));
    expect(Buffer.from(tx.swap!.data.path).toString('hex')).toBe(
      `${USDC.slice(2)}000bb8${DAI.slice(2)}`.toLowerCase(),
    );
    expect(keccak256(tx.swap!.surplusCiphertext)).toBe(
      `0x${tx.swap!.data.surplusCiphertextHash.toString(16).padStart(64, '0')}`,
    );

    const call = decodeFunctionData({ abi: poolAbi, data: tx.data });
    expect(call.functionName).toBe('swap');

    // The proof: E leaves the input asset, the output-asset notes hold exactly minOut, in one own note.
    const input = prover.inputs[0]!;
    expect(input.publicAmountOut).toBe(700n);
    expect(input.publicAssetOut).toBe(daiAsset);
    const outs = mainOutputs(input);
    expect(outs.filter((o) => o.out).map((o) => o.value)).toEqual([700n]);
    expect(outs.filter((o) => !o.out && o.value > 0n).map((o) => o.value)).toEqual([500n]);

    pool.include(tx);
    await scanner.sync();
    const amountOut = ((500n - fee) * 3n) / 2n;
    expect(scanner.balance(usdcAsset)).toBe(500n);
    expect(scanner.balance(daiAsset)).toBe(amountOut);
    const surplus = scanner.notes().find((n) => n.note.value === amountOut - 700n);
    expect(surplus?.note.assetId).toBe(daiAsset);
    expect(scanner.swaps()).toEqual([
      expect.objectContaining({
        commitment: tx.commitments[0],
        tokenIn: USDC,
        tokenOut: DAI,
        amountIn: 500n - fee,
        swapFee: fee,
        amountOut,
        minOut: 700n,
        kept: amountOut,
      }),
    ]);
    // The surplus note is spendable like any other.
    const spend = await builder.send({ to: addressOf(bob), token: DAI, amount: amountOut });
    expect(spend.spends.map((n) => n.note.assetId)).toEqual([daiAsset, daiAsset]);
  });

  it('makes no surplus leaf when the router pays exactly minOut', async () => {
    const { pool, scanner, builder } = await setup([[1_000n, usdcAsset]]);
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 1_000n - swapFeeOf(1_000n),
      route: ONE_HOP,
    });
    pool.include(tx);
    expect(pool.log.some((e) => e.type === 'surplus')).toBe(false);
    await scanner.sync();
    expect(scanner.tree.size).toBe(10);
    expect(scanner.swaps()[0]!.kept).toBe(1_000n - swapFeeOf(1_000n));
  });

  it('pays three recipients in the proof when there is no input-asset change, keeping its own note', async () => {
    const { pool, scanner, builder, prover } = await setup([[1_000n, usdcAsset]]);
    const recipients = [
      { to: addressOf(bob), amount: 100n },
      { to: addressOf(carol), amount: 200n },
      { to: addressOf(bob), amount: 300n },
    ];
    const plan = builder.planSwap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 900n,
      route: ONE_HOP,
      recipients,
    });
    expect(plan).toMatchObject({ change: 0n, ownOut: 300n, followUpSends: 0, merges: 0 });
    expect(plan.inProof).toHaveLength(3);

    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 900n,
      route: ONE_HOP,
      recipients,
    });
    const outs = mainOutputs(prover.inputs[0]!);
    expect(outs.every((o) => o.out)).toBe(true);
    expect(outs.map((o) => o.value).sort((a, b) => Number(a - b))).toEqual([
      100n,
      200n,
      300n,
      300n,
    ]);
    expect(tx.swap!.followUps).toEqual([]);

    pool.swapRate = [1n, 1n];
    pool.include(tx);
    await scanner.sync();
    const bobScanner = await scannerFor(bob, pool);
    const carolScanner = await scannerFor(carol, pool);
    expect(bobScanner.balance(daiAsset)).toBe(400n);
    expect(carolScanner.balance(daiAsset)).toBe(200n);
    expect(scanner.sent().map((p) => [p.value, p.swap])).toEqual(
      expect.arrayContaining([
        [100n, scanner.swaps()[0]!.position],
        [200n, scanner.swaps()[0]!.position],
        [300n, scanner.swaps()[0]!.position],
      ]),
    );
    expect(scanner.swaps()[0]!.kept).toBe(300n + (1_000n - swapFeeOf(1_000n) - 900n));
  });

  it('with input-asset change, fits three recipients only when they take all of minOut', async () => {
    const { builder, prover } = await setup([[2_000n, usdcAsset]]);
    const base = { tokenIn: USDC, tokenOut: DAI, amount: 1_000n, minOut: 900n, route: ONE_HOP };
    const all = await builder.swap({
      ...base,
      recipients: [
        { to: addressOf(bob), amount: 300n },
        { to: addressOf(carol), amount: 300n },
        { to: addressOf(bob), amount: 300n },
      ],
    });
    expect(all.swap!.recipients).toHaveLength(3);
    const outs = mainOutputs(prover.inputs[0]!);
    expect(outs.filter((o) => o.out).map((o) => o.value)).toEqual([300n, 300n, 300n]);
    expect(outs.filter((o) => !o.out).map((o) => o.value)).toEqual([1_000n]);
    builder.release(all);

    const short = builder.planSwap({
      ...base,
      recipients: [
        { to: addressOf(bob), amount: 100n },
        { to: addressOf(carol), amount: 100n },
        { to: addressOf(bob), amount: 100n },
      ],
    });
    expect(short.inProof.map((p) => p.amount)).toEqual([100n, 100n]);
    expect(short.followUps.map((p) => p.amount)).toEqual([100n]);
    expect(short.ownOut).toBe(700n);
    expect(short.change).toBe(1_000n);
  });

  it('never lets a single in-proof note equal minOut and refuses recipients above it', async () => {
    const { builder, prover } = await setup([[2_000n, usdcAsset]]);
    const base = { tokenIn: USDC, tokenOut: DAI, amount: 1_000n, minOut: 900n, route: ONE_HOP };
    expect(() =>
      builder.planSwap({ ...base, recipients: [{ to: addressOf(bob), amount: 900n }] }),
    ).toThrow(/single recipient/);
    expect(() =>
      builder.planSwap({
        ...base,
        recipients: [
          { to: addressOf(bob), amount: 500n },
          { to: addressOf(carol), amount: 401n },
        ],
      }),
    ).toThrow(/more than minOut/);
    expect(() => builder.planSwap({ ...base, tokenOut: USDC })).toThrow(/two different tokens/);
    expect(() => builder.planSwap({ ...base, minOut: 0n })).toThrow(/minOut/);

    for (const recipients of [
      [{ to: addressOf(bob), amount: 899n }],
      [
        { to: addressOf(bob), amount: 450n },
        { to: addressOf(carol), amount: 450n },
      ],
      [],
    ]) {
      const tx = await builder.swap({ ...base, recipients });
      const outs = mainOutputs(prover.inputs.at(-1)!).filter((o) => o.out && o.value > 0n);
      if (recipients.length > 0) expect(outs.some((o) => o.value === 900n)).toBe(false);
      expect(outs.reduce((t, o) => t + o.value, 0n)).toBe(900n);
      builder.release(tx);
    }
  });

  it('pays recipients beyond the slots by follow-up sends right after the swap, tagged in history', async () => {
    const { pool, scanner, builder } = await setup([
      [2_000n, usdcAsset],
      [ETH, feeAsset],
    ]);
    const recipients = Array.from({ length: 7 }, (_, i) => ({
      to: addressOf(i % 2 === 0 ? bob : carol),
      amount: BigInt(10 * (i + 1)),
    }));
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 800n,
      route: ONE_HOP,
      recipients,
    });
    // Change in USDC takes one slot and Alice keeps one: two recipients in the proof, five after it in two sends.
    expect(tx.swap!.recipients.map((p) => p.amount)).toEqual([10n, 20n]);
    expect(tx.swap!.followUps.map((p) => p.amount)).toEqual([30n, 40n, 50n, 60n, 70n]);
    pool.include(tx);

    const sends: PreparedTransaction[] = [];
    const sentBatches: bigint[][] = [];
    const record = await payFollowUps({
      builder,
      scanner,
      swap: tx,
      pollMs: 1,
      submit: async (prepare) => {
        const send = await prepare();
        sends.push(send);
        pool.include(send);
      },
      onSent: (batch) => sentBatches.push(batch.map((p) => p.amount)),
    });
    expect(sentBatches).toEqual([
      [30n, 40n, 50n],
      [60n, 70n],
    ]);
    expect(sends.every((s) => s.kind === 'send' && s.extData.token === 0n)).toBe(true);

    const bobScanner = await scannerFor(bob, pool);
    const carolScanner = await scannerFor(carol, pool);
    expect(bobScanner.balance(daiAsset)).toBe(10n + 30n + 50n + 70n);
    expect(carolScanner.balance(daiAsset)).toBe(20n + 40n + 60n);
    expect(scanner.balance(daiAsset)).toBe(1_000n - swapFeeOf(1_000n) - 280n);

    const history = scanner.sent().map((p) => [p.value, p.swap, p.followUp ?? false]);
    expect(history).toEqual(
      expect.arrayContaining([
        [10n, record.position, false],
        [20n, record.position, false],
        [30n, record.position, true],
        [70n, record.position, true],
      ]),
    );
    expect(history).toHaveLength(7);
  });

  it('reports the recipients still unpaid when a follow-up send fails', async () => {
    const { pool, scanner, builder } = await setup([[2_000n, usdcAsset]]);
    const recipients = Array.from({ length: 4 }, (_, i) => ({
      to: addressOf(bob),
      amount: BigInt(i + 1),
    }));
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 800n,
      route: ONE_HOP,
      recipients,
    });
    pool.include(tx);
    const error = await payFollowUps({
      builder,
      scanner,
      swap: tx,
      pollMs: 1,
      submit: () => Promise.reject(new Error('relayer down')),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FollowUpError);
    expect((error as FollowUpError).remaining.map((p) => p.amount)).toEqual([3n, 4n]);
  });

  it('keeps paying when a follow-up send lands but its submitter then fails, so nobody is paid twice', async () => {
    const { pool, scanner, builder } = await setup([[2_000n, usdcAsset]]);
    const recipients = Array.from({ length: 7 }, (_, i) => ({
      to: addressOf(bob),
      amount: BigInt(i + 1),
    }));
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 800n,
      route: ONE_HOP,
      recipients,
    });
    pool.include(tx);
    const sentBatches: bigint[][] = [];
    let calls = 0;
    await payFollowUps({
      builder,
      scanner,
      swap: tx,
      pollMs: 1,
      submit: async (prepare) => {
        const send = await prepare();
        pool.include(send);
        // The first send lands, then the relayer never answers (RelayClient's unknown_outcome).
        if (calls++ === 0) throw new Error('the relayer that sent it never answered');
      },
      onSent: (batch) => sentBatches.push(batch.map((p) => p.amount)),
    });
    expect(sentBatches).toEqual([
      [3n, 4n, 5n],
      [6n, 7n],
    ]);
    const bobScanner = await scannerFor(bob, pool);
    expect(bobScanner.balance(daiAsset)).toBe(1n + 2n + 3n + 4n + 5n + 6n + 7n);
  });

  it('keeps the notes of a follow-up send that may still land and hands it back as prepared', async () => {
    const { pool, scanner, builder } = await setup([[1_000n, usdcAsset]]);
    const recipients = Array.from({ length: 4 }, (_, i) => ({
      to: addressOf(bob),
      amount: BigInt(i + 1),
    }));
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 1_000n - swapFeeOf(1_000n),
      route: ONE_HOP,
      recipients,
    });
    pool.include(tx);
    let pending: PreparedTransaction | undefined;
    const error = await payFollowUps({
      builder,
      scanner,
      swap: tx,
      pollMs: 1,
      submit: async (prepare) => {
        pending = await prepare();
        throw new Error('the receipt did not come back');
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FollowUpError);
    const { remaining, prepared } = error as FollowUpError;
    expect(remaining.map((p) => p.amount)).toEqual([4n]);
    expect(prepared).toBe(pending);
    expect(builder.holds.size).toBeGreaterThan(0);
    // The only DAI note is held, so a second send cannot be built while the first may land.
    await expect(
      builder.sendMany({
        payments: remaining,
        token: DAI,
        followUpOf: scanner.swaps()[0]!.position,
      }),
    ).rejects.toThrow(InsufficientFundsError);
  });

  it('frees the notes of a follow-up send whose submitter releases them, so a retry can pay', async () => {
    const { pool, scanner, builder } = await setup([[1_000n, usdcAsset]]);
    const recipients = Array.from({ length: 4 }, (_, i) => ({
      to: addressOf(bob),
      amount: BigInt(i + 1),
    }));
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 1_000n - swapFeeOf(1_000n),
      route: ONE_HOP,
      recipients,
    });
    pool.include(tx);
    const error = await payFollowUps({
      builder,
      scanner,
      swap: tx,
      pollMs: 1,
      submit: async (prepare) => {
        // A wallet rejection: the send never left, so the submitter frees its notes.
        builder.release(await prepare());
        throw new Error('wallet rejected');
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FollowUpError);
    const { remaining, prepared } = error as FollowUpError;
    expect(remaining.map((p) => p.amount)).toEqual([4n]);
    expect(prepared).toBeUndefined();
    expect(builder.holds.size).toBe(0);

    const retry = await builder.sendMany({
      payments: remaining,
      token: DAI,
      followUpOf: scanner.swaps()[0]!.position,
    });
    pool.include(retry);
    const bobScanner = await scannerFor(bob, pool);
    expect(bobScanner.balance(daiAsset)).toBe(1n + 2n + 3n + 4n);
  });

  it('reports every follow-up recipient as unpaid when the swap is not seen in time', async () => {
    const { scanner, builder } = await setup([[2_000n, usdcAsset]]);
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 800n,
      route: ONE_HOP,
      recipients: Array.from({ length: 4 }, (_, i) => ({
        to: addressOf(bob),
        amount: BigInt(i + 1),
      })),
    });
    const error = await payFollowUps({
      builder,
      scanner,
      swap: tx,
      pollMs: 1,
      timeoutMs: 0,
      submit: () => Promise.reject(new Error('unreachable')),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FollowUpError);
    expect((error as FollowUpError).remaining.map((p) => p.amount)).toEqual([3n, 4n]);
  });

  it('does not count the fee-lane change as proceeds of a relayed swap into the native coin', async () => {
    const { pool, scanner, builder } = await setup([
      [1_000n, usdcAsset],
      [ETH, feeAsset],
    ]);
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: zeroAddress,
      amount: 1_000n,
      minOut: 900n,
      route: ONE_HOP,
      relay: { relayerFee: 10n ** 15n },
    });
    pool.include(tx);
    await scanner.sync();
    expect(scanner.swaps()[0]!.kept).toBe(1_000n - swapFeeOf(1_000n));
  });

  it('refuses to plan a relayed native-coin swap with no separate native note for the fee lane', async () => {
    const relayerFee = 3n * 10n ** 15n;
    const unrelayed = {
      tokenIn: zeroAddress,
      tokenOut: USDC,
      amount: ETH / 2n,
      minOut: 1n,
      route: ONE_HOP,
    };
    const terms = { ...unrelayed, relay: { relayerFee } };
    const one = await setup([[ETH, feeAsset]]);
    expect(() => one.builder.planSwap(terms)).toThrow(FeeNoteError);
    expect(() => one.builder.planSwap(unrelayed)).not.toThrow();

    const feeLane = relayerFee + moorFeeOnTop(relayerFee);
    const exact = await setup([
      [ETH, feeAsset],
      [feeLane, feeAsset],
    ]);
    expect(() => exact.builder.planSwap(terms)).not.toThrow();
    const short = await setup([
      [ETH, feeAsset],
      [feeLane - 1n, feeAsset],
    ]);
    expect(() => short.builder.planSwap(terms)).toThrow(FeeNoteError);
  });

  it('swaps the native coin in and pays a relayer from a separate native note with the fee-lane MOOR fee', async () => {
    const { pool, scanner, builder } = await setup([
      [ETH, feeAsset],
      [ETH / 10n, feeAsset],
    ]);
    const relayerFee = 3n * 10n ** 15n;
    const tx = await builder.swap({
      tokenIn: zeroAddress,
      tokenOut: USDC,
      amount: ETH / 2n,
      minOut: 1_000n,
      route: ONE_HOP,
      relay: { relayerFee },
    });
    expect(tx.extData.token).toBe(0n);
    // A swap always pays the fee lane's 0.10%, also on a native input (ADR-0030 P6).
    expect(tx.fees.feeLaneMoorFee).toBe(moorFeeOnTop(relayerFee));
    expect(tx.fees.feeLaneMoorFee).toBe(feeLaneMoorFeeFor(tx.extData));
    expect(tx.spends.map((n) => n.note.value)).toEqual([ETH, ETH / 10n]);
    expect(Buffer.from(tx.swap!.data.path.subarray(0, 20)).toString('hex')).toBe(
      WETH.slice(2).toLowerCase(),
    );
    pool.swapRate = [3_000n, 10n ** 15n];
    pool.include(tx);
    await scanner.sync();
    expect(scanner.balance(feeAsset)).toBe(
      ETH / 2n + ETH / 10n - relayerFee - tx.fees.feeLaneMoorFee,
    );
    expect(scanner.balance(usdcAsset)).toBe(
      ((ETH / 2n - swapFeeOf(ETH / 2n)) * 3_000n) / 10n ** 15n,
    );
  });

  it('swaps a token for the native coin, the path ending at the wrapped native coin', async () => {
    const { pool, scanner, builder } = await setup([[5_000n, usdcAsset]]);
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: zeroAddress,
      amount: 5_000n,
      minOut: 10n ** 12n,
      route: { fees: [500, 3000], via: [DAI] },
    });
    expect(tx.swap!.data.tokenOut).toBe(0n);
    expect(tx.swap!.data.path.length).toBe(20 + 2 * 23);
    expect(Buffer.from(tx.swap!.data.path.subarray(-20)).toString('hex')).toBe(
      WETH.slice(2).toLowerCase(),
    );
    pool.swapRate = [10n ** 9n, 1n];
    pool.include(tx);
    await scanner.sync();
    expect(scanner.balance(feeAsset)).toBe((5_000n - swapFeeOf(5_000n)) * 10n ** 9n);
    expect(scanner.swaps()[0]!.tokenOut).toBe(zeroAddress);
  });

  it('leaves every note spendable when the swap reverts below minOut', async () => {
    const { pool, scanner, builder } = await setup([[1_000n, usdcAsset]]);
    pool.swapRate = [1n, 2n];
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 1_000n,
      minOut: 900n,
      route: ONE_HOP,
    });
    expect(() => pool.include(tx)).toThrow(/Too little received/);
    builder.release(tx);
    await scanner.sync();
    expect(scanner.balance(usdcAsset)).toBe(1_000n);
    expect(scanner.swaps()).toEqual([]);
    pool.swapRate = [1n, 1n];
    pool.include(
      await builder.swap({
        tokenIn: USDC,
        tokenOut: DAI,
        amount: 1_000n,
        minOut: 900n,
        route: ONE_HOP,
      }),
    );
    await scanner.sync();
    expect(scanner.balance(daiAsset)).toBe(1_000n - swapFeeOf(1_000n));
  });

  it('puts the swap data and the surplus ciphertext in the relay body', async () => {
    const { builder } = await setup([
      [1_000n, usdcAsset],
      [ETH, feeAsset],
    ]);
    const tx = await builder.swap({
      tokenIn: USDC,
      tokenOut: DAI,
      amount: 500n,
      minOut: 400n,
      route: ONE_HOP,
      relay: { relayerFee: 10n ** 15n },
    });
    const body = relayBody(31337, tx) as ReturnType<typeof relayBody> & {
      swapData: Record<string, string>;
      surplusCiphertext: Hex;
    };
    expect(body.ciphertexts).toHaveLength(5);
    expect(body.transaction.commitments).toHaveLength(5);
    expect(body.extData.swapDataHash).toBe(
      `0x${tx.extData.swapDataHash.toString(16).padStart(64, '0')}`,
    );
    expect(body.swapData).toMatchObject({
      tokenOut: DAI,
      minOut: '400',
      surplusP: tx.swap!.data.surplusP.toString(),
    });
    expect(keccak256(body.surplusCiphertext)).toBe(body.swapData.surplusCiphertextHash);
    expect(JSON.parse(JSON.stringify(body))).toEqual(body);

    builder.release(tx);
    const send = await builder.send({ to: addressOf(bob), token: USDC, amount: 1n });
    expect('swapData' in relayBody(31337, send)).toBe(false);
  });
});

describe('scanner on swap logs', () => {
  it('stops on a surplus note that does not follow a swap', async () => {
    const pool = new FakeChain();
    pool.fund(alice, [[5n, usdcAsset]]);
    const leaf = pool.tree.insert(1n);
    const event: PoolEvent = {
      type: 'surplus',
      blockNumber: pool.block,
      logIndex: 99,
      leafIndex: leaf,
      commitment: 1n,
      value: 1n,
      assetId: usdcAsset,
      ciphertext: new Uint8Array(316),
    };
    pool.log.push(event);
    const scanner = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store: new MemoryStore(),
    });
    await expect(scanner.sync()).rejects.toThrow(ScanIntegrityError);
  });

  it('lists a swap only for the account that made it', async () => {
    const { pool, builder } = await setup([[1_000n, usdcAsset]]);
    pool.include(
      await builder.swap({
        tokenIn: USDC,
        tokenOut: DAI,
        amount: 1_000n,
        minOut: 500n,
        route: ONE_HOP,
        recipients: [
          { to: addressOf(bob), amount: 100n },
          { to: addressOf(bob), amount: 200n },
        ],
      }),
    );
    const bobScanner = await scannerFor(bob, pool);
    expect(bobScanner.swaps()).toEqual([]);
    expect(bobScanner.balance(daiAsset)).toBe(300n);
    expect(FEE_OUTPUT_SLOT).toBe(4);
  });
});
