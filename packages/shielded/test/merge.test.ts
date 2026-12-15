import { zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';

import {
  FeeNoteError,
  InsufficientFundsError,
  MemoryStore,
  Scanner,
  TransactionBuilder,
  deriveShieldedKeys,
  encodeAddress,
  newPaymentAddress,
} from '../src/index';
import type { Holds } from '../src/index';
import {
  FakeChain,
  USDC,
  chain,
  domain,
  feeAsset,
  poolContext,
  stubProver,
  usdcAsset,
} from './fake-chain';

const alice = deriveShieldedKeys(new Uint8Array(64).fill(1), chain);
const bob = deriveShieldedKeys(new Uint8Array(64).fill(2), chain);
const ETH = 10n ** 18n;

async function setup(usdcNotes: bigint[], eth: bigint[] = [ETH]) {
  const pool = new FakeChain();
  pool.fund(alice, [
    ...usdcNotes.map((v): [bigint, bigint] => [v, usdcAsset]),
    ...eth.map((v): [bigint, bigint] => [v, feeAsset]),
  ]);
  const scanner = await Scanner.open({
    confirmations: 0n,
    keys: alice,
    domain,
    source: pool,
    store: new MemoryStore(),
  });
  await scanner.sync();
  let holds: Holds = new Map();
  const builder = new TransactionBuilder({
    keys: alice,
    pool: poolContext,
    scanner,
    prover: stubProver,
    now: () => 1_000n,
    onHoldsChange: (next) => (holds = next),
  });
  return { pool, scanner, builder, holds: () => holds };
}

describe('note merging', () => {
  it('plans no merge when two notes cover the payment, one per extra note otherwise', async () => {
    const { builder } = await setup([400n, 300n, 200n, 100n]);
    expect(builder.planSend({ token: USDC, amount: 400n })).toEqual({
      notes: 1,
      merges: 0,
      mixesLabels: false,
    });
    expect(builder.planSend({ token: USDC, amount: 700n })).toEqual({
      notes: 2,
      merges: 0,
      mixesLabels: false,
    });
    expect(builder.planSend({ token: USDC, amount: 701n })).toEqual({
      notes: 3,
      merges: 1,
      mixesLabels: false,
    });
    expect(builder.planSend({ token: USDC, amount: 1_000n })).toEqual({
      notes: 4,
      merges: 2,
      mixesLabels: false,
    });
    expect(() => builder.planSend({ token: USDC, amount: 1_001n })).toThrow(InsufficientFundsError);
  });

  it('counts a native withdrawal by its amount entered; the relayer fee comes from the fee lane', async () => {
    const { builder } = await setup([], [ETH, ETH, ETH]);
    expect(builder.planWithdraw({ token: zeroAddress, amount: 2n * ETH })).toEqual({
      notes: 2,
      merges: 0,
      mixesLabels: false,
    });
    expect(builder.planWithdraw({ token: zeroAddress, amount: 2n * ETH + 1n })).toEqual({
      notes: 3,
      merges: 1,
      mixesLabels: false,
    });
  });

  it('refuses to plan a relayed payment when every native note is needed for the amount', async () => {
    const { builder } = await setup([], [ETH, ETH, ETH]);
    const relay = { relayerFee: 10n ** 15n };
    expect(builder.planSend({ token: zeroAddress, amount: 2n * ETH, relay })).toEqual({
      notes: 2,
      merges: 0,
      mixesLabels: false,
    });
    expect(() =>
      builder.planSend({ token: zeroAddress, amount: 3n * ETH - relay.relayerFee, relay }),
    ).toThrow(FeeNoteError);
    expect(() =>
      builder.planWithdraw({ token: zeroAddress, amount: 3n * ETH - relay.relayerFee, relay }),
    ).toThrow(FeeNoteError);
    // Without a relayer the wallet pays gas, so the same amounts plan fine.
    expect(builder.planSend({ token: zeroAddress, amount: 3n * ETH }).merges).toBe(1);
  });

  it('refuses a send that needs more than two notes, and a merge with nothing to merge', async () => {
    const { builder } = await setup([400n, 300n, 200n]);
    const to = encodeAddress(newPaymentAddress(bob));
    await expect(builder.send({ to, token: USDC, amount: 800n })).rejects.toThrow(/merge them/);
    await expect(builder.merge({ token: USDC, amount: 700n })).rejects.toThrow(/nothing to merge/);
  });

  it('chains merges, two smallest notes at a time, until the payment fits in one transaction', async () => {
    const { pool, scanner, builder } = await setup([100n, 100n, 100n, 100n]);
    const to = encodeAddress(newPaymentAddress(bob));
    expect(builder.planSend({ token: USDC, amount: 350n }).merges).toBe(2);

    const values: bigint[][] = [];
    for (let step = 0; builder.planSend({ token: USDC, amount: 350n }).merges > 0; step++) {
      const merge = await builder.merge({ token: USDC, amount: 350n });
      expect(merge.kind).toBe('merge');
      expect(merge.spends).toHaveLength(2);
      expect(merge.extData).toMatchObject({
        extAmount: 0n,
        moorFee: 0n,
        relayerFee: 0n,
        token: 0n,
      });
      expect(merge.fees).toEqual({ moorFee: 0n, relayerFee: 0n, refund: 0n });
      values.push(merge.spends.map((n) => n.note.value));
      pool.include(merge);
      await scanner.sync();
      expect(step).toBeLessThan(2);
    }
    // The first merge joins two 100s; the second joins the last two 100s (the merged 200 is the largest).
    expect(values).toEqual([
      [100n, 100n],
      [100n, 100n],
    ]);
    expect(
      scanner
        .notes()
        .filter((n) => n.note.assetId === usdcAsset)
        .map((n) => n.note.value),
    ).toEqual([200n, 200n]);
    expect(scanner.balance(usdcAsset)).toBe(400n);

    const payment = await builder.send({ to, token: USDC, amount: 350n });
    expect(payment.spends.map((n) => n.note.value)).toEqual([200n, 200n]);
  });

  it('pays the relayer from the fee lane on a relayed merge, with no MOOR fee', async () => {
    const { pool, scanner, builder } = await setup([300n, 200n, 100n]);
    const relayerFee = 3n * 10n ** 15n;
    const merge = await builder.merge({ token: USDC, amount: 550n, relay: { relayerFee } });
    expect(merge.fees.relayerFee).toBe(relayerFee);
    expect(merge.fees.moorFee).toBe(0n);
    expect(merge.spends.map((n) => n.note.assetId)).toEqual([usdcAsset, usdcAsset, feeAsset]);

    pool.include(merge);
    await scanner.sync();
    expect(scanner.balance(usdcAsset)).toBe(600n);
    expect(scanner.balance(feeAsset)).toBe(ETH - relayerFee);
    // The merged note (100 + 200) is Alice's: her scanner found it at a new leaf.
    expect(scanner.notes().some((n) => n.note.value === 300n && n.position >= 5)).toBe(true);
  });
});

describe('holds across a reload', () => {
  it('reports the notes a built transaction holds and frees them once seen spent', async () => {
    const { pool, scanner, builder, holds } = await setup([400n, 300n]);
    const to = encodeAddress(newPaymentAddress(bob));
    const tx = await builder.send({ to, token: USDC, amount: 350n });
    expect([...holds().keys()]).toEqual(tx.spends.map((n) => n.nullifier));

    // A new builder from the saved holds, as after a page reload, does not pick the held note.
    const reopened = new TransactionBuilder({
      keys: alice,
      pool: poolContext,
      scanner,
      prover: stubProver,
      now: () => 1_000n,
      holds: holds(),
    });
    const next = await reopened.send({ to, token: USDC, amount: 300n });
    expect(next.spends.map((n) => n.note.value)).toEqual([300n]);

    pool.include(tx);
    await scanner.sync();
    expect(builder.planSend({ token: USDC, amount: 1n })).toEqual({
      notes: 1,
      merges: 0,
      mixesLabels: false,
    });
    expect(holds().size).toBe(0);
  });
});
