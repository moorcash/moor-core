import { describe, expect, it } from 'vitest';

import {
  BLS12_381_R,
  IncrementalMerkleTree,
  domainValue,
  noteCommitment,
  outputRho,
} from '@moor/circuits';

import {
  MemoryStore,
  ScanIntegrityError,
  DEFAULT_CONFIRMATIONS,
  Scanner,
  deriveShieldedKeys,
  encryptNote,
  evmChain,
  newPaymentAddress,
} from '../src/index';
import type { PaymentAddress, PoolEvent, PoolEventSource } from '../src/index';

const chain = evmChain(31337n);
const domain = domainValue(1, 31337n, new Uint8Array(32).fill(5));
const alice = deriveShieldedKeys(new Uint8Array(64).fill(1), chain);
const bob = deriveShieldedKeys(new Uint8Array(64).fill(2), chain);
const USDC = 77n;
const ETH = 88n;

const randomField = () =>
  BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`) %
  BLS12_381_R;

/**
 * A synthetic chain: each transaction logs three nullifiers then five commitments, as Pool.transact does; outputs a
 * test leaves out are zero-value notes to Bob.
 */
class FakePool implements PoolEventSource {
  readonly log: PoolEvent[] = [];
  readonly tree = new IncrementalMerkleTree();
  private readonly roots = new Set<bigint>([this.tree.root]);
  block = 100n;

  transact(
    outputs: [PaymentAddress, bigint, bigint][],
    nullifiers = [randomField(), randomField(), randomField()],
  ) {
    this.block += 1n;
    let logIndex = 0;
    for (const nullifier of nullifiers) {
      this.log.push({
        type: 'nullifier',
        blockNumber: this.block,
        logIndex: logIndex++,
        nullifier,
      });
    }
    const padded = [...outputs];
    while (padded.length < 5) padded.push([newPaymentAddress(bob), 0n, ETH]);
    padded.forEach(([to, value, assetId], j) => {
      const note = {
        value,
        assetId,
        owner: to.ownerD,
        rho: outputRho(nullifiers as [bigint, bigint, bigint], j),
        rseed: crypto.getRandomValues(new Uint8Array(32)),
        label: 0x1abe1n,
      };
      const commitment = noteCommitment(domain, note);
      const leafIndex = this.tree.insert(commitment);
      this.roots.add(this.tree.root);
      this.log.push({
        type: 'commitment',
        blockNumber: this.block,
        logIndex: logIndex++,
        leafIndex,
        commitment,
        ciphertext: encryptNote({ note, recipient: to, domain, ovk: bob.ovk }),
      });
    });
  }

  latestBlock() {
    return Promise.resolve(this.block);
  }

  events(from: bigint, to: bigint) {
    // Reversed on purpose: the scanner must order events itself.
    return Promise.resolve(
      this.log.filter((e) => e.blockNumber >= from && e.blockNumber <= to).reverse(),
    );
  }

  isKnownRoot(root: bigint) {
    return Promise.resolve(this.roots.has(root));
  }
}

const toAlice = () => newPaymentAddress(alice);
const toBob = () => newPaymentAddress(bob);

describe('scanner', () => {
  it('mirrors the tree, finds the account notes, skips zero-value outputs and others notes', async () => {
    const pool = new FakePool();
    pool.transact([
      [toAlice(), 5_000n, USDC],
      [toAlice(), 0n, USDC],
      [toAlice(), 0n, ETH],
    ]);
    pool.transact([
      [toBob(), 9n, USDC],
      [toAlice(), 2n * 10n ** 18n, ETH],
      [toBob(), 0n, ETH],
    ]);
    pool.transact([
      [toBob(), 1n, USDC],
      [toBob(), 1n, USDC],
      [toBob(), 0n, ETH],
    ]);

    const store = new MemoryStore();
    const scanner = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store,
      startBlock: 100n,
      pageSize: 1n,
    });
    const result = await scanner.sync();
    expect(result.found).toHaveLength(2);
    expect(scanner.tree.root).toBe(pool.tree.root);
    expect(scanner.tree.size).toBe(15);
    expect(scanner.balances()).toEqual(
      new Map([
        [USDC, 5_000n],
        [ETH, 2n * 10n ** 18n],
      ]),
    );
    expect(scanner.notes().map((n) => n.position)).toEqual([0, 6]);

    const bobScanner = await Scanner.open({
      confirmations: 0n,
      keys: bob,
      domain,
      source: pool,
      store: new MemoryStore(),
    });
    await bobScanner.sync();
    expect(bobScanner.balance(USDC)).toBe(11n);
  });

  it('marks a note spent when its nullifier appears, and keeps that across a reopen', async () => {
    const pool = new FakePool();
    pool.transact([
      [toAlice(), 700n, USDC],
      [toAlice(), 300n, USDC],
      [toAlice(), 0n, ETH],
    ]);
    const store = new MemoryStore();
    const scanner = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store,
    });
    await scanner.sync();
    const [first] = scanner.notes();

    pool.transact(
      [
        [toBob(), 700n, USDC],
        [toAlice(), 0n, USDC],
        [toAlice(), 0n, ETH],
      ],
      [first!.nullifier, randomField(), randomField()],
    );
    const result = await scanner.sync();
    expect(result.spent.map((n) => n.position)).toEqual([0]);
    expect(scanner.balance(USDC)).toBe(300n);
    expect(scanner.notes({ includeSpent: true })).toHaveLength(2);

    const reopened = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store,
    });
    expect(reopened.tree.root).toBe(pool.tree.root);
    expect(reopened.balance(USDC)).toBe(300n);
    const nothingNew = await reopened.sync();
    expect(nothingNew.found).toHaveLength(0);
  });

  it('finds a note created and spent inside the same page', async () => {
    const pool = new FakePool();
    pool.transact([
      [toAlice(), 50n, USDC],
      [toAlice(), 0n, USDC],
      [toAlice(), 0n, ETH],
    ]);
    const probe = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store: new MemoryStore(),
    });
    await probe.sync();
    pool.transact(
      [
        [toBob(), 50n, USDC],
        [toBob(), 0n, USDC],
        [toBob(), 0n, ETH],
      ],
      [probe.notes()[0]!.nullifier, randomField(), randomField()],
    );

    const scanner = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store: new MemoryStore(),
      pageSize: 1_000n,
    });
    await scanner.sync();
    expect(scanner.balance(USDC)).toBe(0n);
    expect(scanner.notes({ includeSpent: true })[0]?.spent).toBe(true);
  });

  it('stops on a missing leaf, a commitment without its nullifiers, or a root the pool never had', async () => {
    const pool = new FakePool();
    pool.transact([
      [toAlice(), 1n, USDC],
      [toAlice(), 0n, USDC],
      [toAlice(), 0n, ETH],
    ]);
    pool.transact([
      [toAlice(), 1n, USDC],
      [toAlice(), 0n, USDC],
      [toAlice(), 0n, ETH],
    ]);

    const gap = {
      latestBlock: () => pool.latestBlock(),
      events: async (a: bigint, b: bigint) =>
        (await pool.events(a, b)).filter((e) => !(e.type === 'commitment' && e.leafIndex === 1)),
    };
    await expect(
      (
        await Scanner.open({
          confirmations: 0n,
          keys: alice,
          domain,
          source: gap,
          store: new MemoryStore(),
        })
      ).sync(),
    ).rejects.toThrow(ScanIntegrityError);

    const noNullifiers = {
      latestBlock: () => pool.latestBlock(),
      events: async (a: bigint, b: bigint) =>
        (await pool.events(a, b)).filter((e) => e.type === 'commitment'),
    };
    await expect(
      (
        await Scanner.open({
          confirmations: 0n,
          keys: alice,
          domain,
          source: noNullifiers,
          store: new MemoryStore(),
        })
      ).sync(),
    ).rejects.toThrow(/three nullifiers/);

    const foreignRoot = {
      latestBlock: () => pool.latestBlock(),
      events: (a: bigint, b: bigint) => pool.events(a, b),
      isKnownRoot: () => Promise.resolve(false),
    };
    await expect(
      (
        await Scanner.open({
          confirmations: 0n,
          keys: alice,
          domain,
          source: foreignRoot,
          store: new MemoryStore(),
        })
      ).sync(),
    ).rejects.toThrow(/root/);
  });

  it('does not save a page whose root the pool never had, so a reopened scanner recovers', async () => {
    const pool = new FakePool();
    pool.transact([
      [toAlice(), 7n, USDC],
      [toAlice(), 0n, USDC],
      [toAlice(), 0n, ETH],
    ]);
    pool.transact([
      [toAlice(), 3n, USDC],
      [toAlice(), 0n, USDC],
      [toAlice(), 0n, ETH],
    ]);
    const store = new MemoryStore();
    const options = { keys: alice, domain, store, startBlock: 100n, pageSize: 1n };

    // Honest for the first page with leaves, wrong once on the second, as a lagging RPC node would be.
    let checks = 0;
    const flaky: PoolEventSource = {
      latestBlock: () => pool.latestBlock(),
      events: (a, b) => pool.events(a, b),
      isKnownRoot: (root) => (++checks === 2 ? Promise.resolve(false) : pool.isKnownRoot(root)),
    };
    const first = await Scanner.open({ confirmations: 0n, ...options, source: flaky });
    await expect(first.sync()).rejects.toThrow(ScanIntegrityError);
    await expect(first.sync()).rejects.toThrow(/reopen/);

    const saved = await store.load();
    expect(saved?.nextBlock).toBe(102n);
    expect(saved?.leaves).toHaveLength(5);

    const reopened = await Scanner.open({ confirmations: 0n, ...options, source: flaky });
    await reopened.sync();
    expect(reopened.tree.root).toBe(pool.tree.root);
    expect(reopened.balance(USDC)).toBe(10n);
    expect((await store.load())?.nextBlock).toBe(103n);
  });

  it('defaults to DEFAULT_CONFIRMATIONS behind the head', () => {
    expect(DEFAULT_CONFIRMATIONS).toBe(10n);
  });

  it('stays the given number of confirmations behind the head', async () => {
    const pool = new FakePool();
    for (const value of [1n, 2n, 4n]) {
      pool.transact([
        [toAlice(), value, USDC],
        [toAlice(), 0n, USDC],
        [toAlice(), 0n, ETH],
      ]);
    }
    const scanner = await Scanner.open({
      keys: alice,
      domain,
      source: pool,
      store: new MemoryStore(),
      startBlock: 100n,
      confirmations: 2n,
    });
    const result = await scanner.sync();
    expect(result.toBlock).toBe(101n);
    expect(scanner.balance(USDC)).toBe(1n);

    const idle = await scanner.sync();
    expect(idle.toBlock).toBe(101n);
    expect(idle.found).toHaveLength(0);

    pool.transact([
      [toAlice(), 8n, USDC],
      [toAlice(), 0n, USDC],
      [toAlice(), 0n, ETH],
    ]);
    await scanner.sync();
    expect(scanner.balance(USDC)).toBe(3n);
  });
});
