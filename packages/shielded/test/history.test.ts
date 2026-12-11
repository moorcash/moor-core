import { describe, expect, it } from 'vitest';

import {
  MemoryStore,
  Scanner,
  TransactionBuilder,
  deriveShieldedKeys,
  encodeAddress,
  newPaymentAddress,
} from '../src/index';
import type { ShieldedKeys } from '../src/index';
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

const scannerFor = async (keys: ShieldedKeys, pool: FakeChain, store = new MemoryStore()) => {
  const scanner = await Scanner.open({ confirmations: 0n, keys, domain, source: pool, store });
  await scanner.sync();
  return scanner;
};

describe('sent history', () => {
  it('lists a private send to someone else from the outgoing ciphertext, not the change, merges or deposits', async () => {
    const pool = new FakeChain();
    pool.fund(alice, [
      [400n, usdcAsset],
      [300n, usdcAsset],
      [200n, usdcAsset],
      [10n ** 18n, feeAsset],
    ]);
    const store = new MemoryStore();
    const scanner = await scannerFor(alice, pool, store);
    const builder = new TransactionBuilder({
      keys: alice,
      pool: poolContext,
      scanner,
      prover: stubProver,
    });
    const bobAddress = encodeAddress(newPaymentAddress(bob));

    const merge = await builder.merge({ token: USDC, amount: 850n });
    pool.include(merge);
    await scanner.sync();
    const deposit = await builder.deposit({ token: USDC, amount: 5n });
    pool.include(deposit);
    const payment = await builder.send({
      to: bobAddress,
      token: USDC,
      amount: 850n,
      memo: Uint8Array.of(7),
    });
    pool.include(payment);
    const result = await scanner.sync();

    expect(result.sent).toHaveLength(1);
    const [sent] = scanner.sent();
    expect(sent).toMatchObject({
      recipient: bobAddress,
      value: 850n,
      assetId: usdcAsset,
      blockNumber: pool.block,
      time: FakeChain.timeOf(pool.block),
      commitment: payment.commitments[0],
    });
    expect(sent!.memo[0]).toBe(7);
    expect(scanner.sent()).toHaveLength(1);

    // Bob receives it but sent nothing; a scanner reopened from the store has the same history.
    const bobScanner = await scannerFor(bob, pool);
    expect(bobScanner.balance(usdcAsset)).toBe(850n);
    expect(bobScanner.sent()).toEqual([]);
    const reopened = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store,
    });
    expect(reopened.sent()).toEqual(scanner.sent());
  });

  it('marks a note as received only when someone else built its transaction, and keeps the mark in the store', async () => {
    const pool = new FakeChain();
    pool.fund(alice, [
      [400n, usdcAsset],
      [10n ** 18n, feeAsset],
    ]);
    const store = new MemoryStore();
    const scanner = await scannerFor(alice, pool, store);
    const builder = new TransactionBuilder({
      keys: alice,
      pool: poolContext,
      scanner,
      prover: stubProver,
    });
    pool.include(await builder.deposit({ token: USDC, amount: 5n }));
    pool.include(
      await builder.send({ to: encodeAddress(newPaymentAddress(bob)), token: USDC, amount: 100n }),
    );
    await scanner.sync();

    // The funding came from outside; the deposit and the change are alice's own.
    const received = scanner.notes({ includeSpent: true }).filter((n) => n.received);
    expect(received.map((n) => n.note.value).sort()).toEqual([400n, 10n ** 18n].sort());
    expect(received.every((n) => n.time !== undefined)).toBe(true);
    expect(
      scanner
        .notes()
        .filter((n) => !n.received)
        .map((n) => n.note.value)
        .sort(),
    ).toEqual([5n, 300n].sort());

    const bobStore = new MemoryStore();
    const bobScanner = await scannerFor(bob, pool, bobStore);
    expect(bobScanner.notes()).toMatchObject([
      { received: true, time: FakeChain.timeOf(pool.block), note: { value: 100n } },
    ]);
    const reopened = await Scanner.open({
      confirmations: 0n,
      keys: bob,
      domain,
      source: pool,
      store: bobStore,
    });
    expect(reopened.notes()).toEqual(bobScanner.notes());
  });

  it('asks the chain the same things for a sender as for a stranger', async () => {
    const pool = new FakeChain();
    pool.fund(alice, [
      [400n, usdcAsset],
      [10n ** 18n, feeAsset],
    ]);
    const scanner = await scannerFor(alice, pool);
    const builder = new TransactionBuilder({
      keys: alice,
      pool: poolContext,
      scanner,
      prover: stubProver,
    });
    pool.include(
      await builder.send({ to: encodeAddress(newPaymentAddress(bob)), token: USDC, amount: 100n }),
    );

    const callsOf = async (keys: ShieldedKeys) => {
      pool.calls.length = 0;
      await scannerFor(keys, pool);
      return [...pool.calls];
    };
    const sender = await callsOf(alice);
    const stranger = await callsOf(deriveShieldedKeys(new Uint8Array(64).fill(3), chain));
    expect(sender).toEqual(stranger);
    expect(sender.every((call) => /^(latestBlock|isKnownRoot|events \d+-\d+)$/.test(call))).toBe(
      true,
    );
  });
});
