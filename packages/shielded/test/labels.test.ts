import { ASSOC_TREE_DEPTH, IncrementalMerkleTree, mixLabel } from '@moor/circuits';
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
import {
  FUND_LABEL,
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
const OTHER_LABEL = 0x0dd5n;

async function setup(notes: [bigint, bigint, bigint][]) {
  const pool = new FakeChain();
  pool.fund(alice, [...notes, [ETH, feeAsset, FUND_LABEL]]);
  const scanner = await Scanner.open({
    confirmations: 0n,
    keys: alice,
    domain,
    source: pool,
    store: new MemoryStore(),
  });
  await scanner.sync();
  const builder = new TransactionBuilder({
    keys: alice,
    pool: poolContext,
    scanner,
    prover: stubProver,
    now: () => 1_000n,
  });
  return { pool, scanner, builder };
}

describe('deposit labels (ADR-0034)', () => {
  it('spends notes of one label when that label alone covers the amount, so the new notes keep it', async () => {
    const { builder } = await setup([
      [300n, usdcAsset, FUND_LABEL],
      [250n, usdcAsset, OTHER_LABEL],
      [200n, usdcAsset, FUND_LABEL],
    ]);
    // Largest first across labels would take 300 + 250 and mix them; 300 + 200 keeps one label.
    expect(builder.planSend({ token: USDC, amount: 450n })).toEqual({
      notes: 2,
      merges: 0,
      mixesLabels: false,
    });
    const tx = await builder.send({
      to: encodeAddress(newPaymentAddress(bob)),
      token: USDC,
      amount: 450n,
    });
    expect(tx.spends.map((n) => n.note.value)).toEqual([300n, 200n]);
  });

  it('says when no single label covers the amount, and gives the new notes a mixed label', async () => {
    const { pool, scanner, builder } = await setup([
      [300n, usdcAsset, FUND_LABEL],
      [250n, usdcAsset, OTHER_LABEL],
    ]);
    expect(builder.planSend({ token: USDC, amount: 500n }).mixesLabels).toBe(true);
    const tx = await builder.send({
      to: encodeAddress(newPaymentAddress(bob)),
      token: USDC,
      amount: 500n,
    });
    pool.include(tx);
    await scanner.sync();
    const change = scanner
      .notes()
      .find((n) => n.note.assetId === usdcAsset && n.note.value === 50n);
    expect(change?.note.label).toBe(mixLabel(FUND_LABEL, OTHER_LABEL));
  });

  it('gives a deposit one fresh label that the recipient reads from the ciphertext', async () => {
    const { pool, scanner, builder } = await setup([]);
    const tx = await builder.deposit({ token: USDC, amount: 1_000n });
    pool.include(tx);
    await scanner.sync();
    const deposited = scanner.notes().filter((n) => n.note.assetId === usdcAsset);
    expect(deposited.length).toBeGreaterThan(0);
    const label = deposited[0]!.note.label;
    expect(label).not.toBe(FUND_LABEL);
    expect(deposited.every((n) => n.note.label === label)).toBe(true);
    expect(tx.assocRoot).toBe(0n);
  });

  it('proves a withdrawal against an association set when given one, and uses root 0 otherwise', async () => {
    const { builder } = await setup([[500n, usdcAsset, FUND_LABEL]]);
    const set = new IncrementalMerkleTree(ASSOC_TREE_DEPTH);
    set.insert(OTHER_LABEL);
    set.insert(FUND_LABEL);
    const recipient = '0x00000000000000000000000000000000000000a1';
    const proven = await builder.withdraw({
      recipient,
      token: USDC,
      amount: 200n,
      associationSet: set,
    });
    expect(proven.assocRoot).toBe(set.root);
    builder.release(proven);
    const plain = await builder.withdraw({ recipient, token: USDC, amount: 200n });
    expect(plain.assocRoot).toBe(0n);
  });

  it('spends only notes the set holds, the fee note included, when withdrawing against a set', async () => {
    const { builder } = await setup([
      [400n, usdcAsset, OTHER_LABEL],
      [300n, usdcAsset, FUND_LABEL],
      // A larger native note from a deposit outside the set: the fee lane must not take it.
      [5n * ETH, feeAsset, OTHER_LABEL],
    ]);
    const set = new IncrementalMerkleTree(ASSOC_TREE_DEPTH);
    set.insert(FUND_LABEL);
    const recipient = '0x00000000000000000000000000000000000000a1';
    const relay = { relayerFee: 10n ** 15n };
    const tx = await builder.withdraw({
      recipient,
      token: USDC,
      amount: 250n,
      relay,
      associationSet: set,
    });
    expect(tx.spends.map((n) => n.note.label)).toEqual([FUND_LABEL, FUND_LABEL]);
    expect(tx.spends.map((n) => n.note.assetId)).toEqual([usdcAsset, feeAsset]);
    expect(tx.assocRoot).toBe(set.root);
  });

  it('refuses a withdrawal against a set when the notes it holds cannot cover the amount or the fee', async () => {
    const { builder } = await setup([
      [400n, usdcAsset, OTHER_LABEL],
      [300n, usdcAsset, FUND_LABEL],
    ]);
    const set = new IncrementalMerkleTree(ASSOC_TREE_DEPTH);
    set.insert(FUND_LABEL);
    const recipient = '0x00000000000000000000000000000000000000a1';
    expect(() => builder.planWithdraw({ token: USDC, amount: 350n, associationSet: set })).toThrow(
      InsufficientFundsError,
    );
    const other = new IncrementalMerkleTree(ASSOC_TREE_DEPTH);
    other.insert(OTHER_LABEL);
    // The USDC notes of OTHER_LABEL cover it, but the only native note is FUND_LABEL's.
    await expect(
      builder.withdraw({
        recipient,
        token: USDC,
        amount: 350n,
        relay: { relayerFee: 10n ** 15n },
        associationSet: other,
      }),
    ).rejects.toThrow(FeeNoteError);
  });
});
