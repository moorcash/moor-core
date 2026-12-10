import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';

import {
  IndexedDbStore,
  STORE_SCHEMA_VERSION,
  Scanner,
  StaleStoreError,
  StoreConflictError,
  StoreError,
  TransactionBuilder,
  deriveShieldedKeys,
  encodeAddress,
  newPaymentAddress,
} from '../src/index';
import type { ShieldedKeys } from '../src/index';
import {
  FakeChain,
  POOL,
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

const open = (indexedDB: IDBFactory, keys: ShieldedKeys = alice, pool = POOL) =>
  IndexedDbStore.open({ keys, pool, indexedDB });

/** Every value in a database, raw, as anyone with access to the browser profile would see it. */
async function rawDump(indexedDB: IDBFactory, name: string): Promise<string> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
  const parts: string[] = [];
  for (const store of db.objectStoreNames) {
    const [keys, values] = await Promise.all(
      ['getAllKeys', 'getAll'].map(
        (method) =>
          new Promise<unknown[]>((resolve, reject) => {
            const req = db.transaction(store).objectStore(store)[method as 'getAll']();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
          }),
      ),
    );
    parts.push(
      JSON.stringify([keys, values], (_, v: unknown) =>
        v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v,
      ),
    );
  }
  db.close();
  return parts.join('\n');
}

const hexLE = (value: bigint, bytes = 32) => {
  const out = Buffer.alloc(bytes);
  for (let i = 0, v = value; i < bytes; i++, v >>= 8n) out[i] = Number(v & 0xffn);
  return out.toString('hex');
};

async function scenario(indexedDB: IDBFactory) {
  const pool = new FakeChain();
  pool.fund(alice, [
    [400_000_000n, usdcAsset],
    [300_000_000n, usdcAsset],
    [10n ** 18n, feeAsset],
  ]);
  const store = await open(indexedDB);
  const scanner = await Scanner.open({
    confirmations: 0n,
    keys: alice,
    domain,
    source: pool,
    store,
  });
  await scanner.sync();
  const builder = new TransactionBuilder({
    keys: alice,
    pool: poolContext,
    scanner,
    prover: stubProver,
    onHoldsChange: (holds) => void store.saveHolds(holds),
  });
  const bobAddress = encodeAddress(newPaymentAddress(bob));
  const payment = await builder.send({ to: bobAddress, token: USDC, amount: 350_000_000n });
  pool.include(payment);
  await scanner.sync();
  return { pool, store, scanner, builder, bobAddress };
}

describe('IndexedDbStore', () => {
  it('resumes a scanner after a reload: same notes, spent set, sent history and tree, no rescan', async () => {
    const indexedDB = new IDBFactory();
    const { pool, store, scanner } = await scenario(indexedDB);
    store.close();

    const reopened = await open(indexedDB);
    const resumed = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store: reopened,
    });
    expect(resumed.notes({ includeSpent: true })).toEqual(scanner.notes({ includeSpent: true }));
    expect(resumed.notes().map((n) => n.note.value)).toEqual(
      scanner.notes().map((n) => n.note.value),
    );
    expect(resumed.notes({ includeSpent: true }).filter((n) => n.spent)).toHaveLength(1);
    expect(resumed.sent()).toEqual(scanner.sent());
    expect(resumed.sent()).toHaveLength(1);
    expect(resumed.tree.root).toBe(scanner.tree.root);
    expect(resumed.tree.size).toBe(pool.tree.size);
    expect(resumed.balance(usdcAsset)).toBe(350_000_000n);

    // Only blocks after the saved position are read again.
    pool.requests.length = 0;
    await resumed.sync();
    expect(pool.requests).toEqual([]);
    pool.fund(alice, [[5n, usdcAsset]]);
    await resumed.sync();
    expect(pool.requests).toEqual([[pool.block, pool.block]]);
    expect(resumed.balance(usdcAsset)).toBe(350_000_005n);
  });

  it('keeps held notes across a reload', async () => {
    const indexedDB = new IDBFactory();
    const { store, builder } = await scenario(indexedDB);
    const tx = await builder.send({
      to: encodeAddress(newPaymentAddress(bob)),
      token: USDC,
      amount: 1n,
    });
    await new Promise((r) => setTimeout(r, 10));
    store.close();
    const holds = await (await open(indexedDB)).loadHolds();
    expect([...holds.keys()]).toEqual(tx.spends.map((n) => n.nullifier));
    expect([...holds.values()]).toEqual(tx.spends.map(() => tx.extData.deadline));
  });

  it('stores no note value, secret, nullifier, recipient or account in the clear', async () => {
    const indexedDB = new IDBFactory();
    const { store, scanner, bobAddress } = await scenario(indexedDB);
    const dump = await rawDump(indexedDB, store.name);
    expect(dump.length).toBeGreaterThan(1000);
    for (const owned of scanner.notes({ includeSpent: true })) {
      expect(dump).not.toContain(Buffer.from(owned.note.rseed).toString('hex'));
      expect(dump).not.toContain(hexLE(owned.nullifier));
      expect(dump).not.toContain(owned.nullifier.toString());
      expect(dump).not.toContain(owned.note.value.toString());
      expect(dump).not.toContain(hexLE(owned.note.value, 16));
      expect(dump).not.toContain(Buffer.from(owned.diversifier).toString('hex'));
    }
    expect(dump).not.toContain(bobAddress);
    expect(dump).not.toContain(Buffer.from(alice.ovk).toString('hex'));
    expect(dump).not.toContain(POOL.slice(2).toLowerCase());
    expect(store.name).toMatch(/^moor-shielded-[0-9a-f]{32}$/);
  });

  it('gives every account and pool its own database', async () => {
    const indexedDB = new IDBFactory();
    const a = await open(indexedDB);
    const b = await open(indexedDB, bob);
    const c = await open(indexedDB, alice, '0x00000000000000000000000000000000000000bb');
    expect(new Set([a.name, b.name, c.name]).size).toBe(3);
    expect(await b.load()).toBeUndefined();
  });

  it('refuses a record moved to another slot or altered', async () => {
    const indexedDB = new IDBFactory();
    const { store } = await scenario(indexedDB);
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open(store.name);
      req.onsuccess = () => resolve(req.result);
    });
    const keys = await new Promise<IDBValidKey[]>((resolve) => {
      const req = db.transaction('notes').objectStore('notes').getAllKeys();
      req.onsuccess = () => resolve(req.result);
    });
    const records = await new Promise<Uint8Array[]>((resolve) => {
      const req = db.transaction('notes').objectStore('notes').getAll();
      req.onsuccess = () => resolve(req.result as Uint8Array[]);
    });
    expect(keys.length).toBeGreaterThanOrEqual(2);
    await new Promise<void>((resolve) => {
      const tx = db.transaction('notes', 'readwrite');
      tx.objectStore('notes').put(records[1], keys[0]);
      tx.oncomplete = () => resolve();
    });
    db.close();
    await expect(store.load()).rejects.toThrow(StoreError);
  });

  it('upgrades from an empty database and refuses one written by a newer app', async () => {
    const indexedDB = new IDBFactory();
    const store = await open(indexedDB);
    expect(await store.load()).toBeUndefined();
    store.close();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(store.name, STORE_SCHEMA_VERSION + 1);
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
    });
    await expect(open(indexedDB)).rejects.toThrow(/newer version/);

    await IndexedDbStore.delete({ keys: alice, pool: POOL, indexedDB });
    expect(await (await open(indexedDB)).load()).toBeUndefined();
  });

  it('refuses to write over pages another tab saved since it read the store', async () => {
    const indexedDB = new IDBFactory();
    const pool = new FakeChain();
    pool.fund(alice, [[1n, usdcAsset]]);
    const scanWith = async (store: IndexedDbStore) => {
      const scanner = await Scanner.open({
        confirmations: 0n,
        keys: alice,
        domain,
        source: pool,
        store,
      });
      await scanner.sync();
      return scanner;
    };
    const tabA = await open(indexedDB);
    await scanWith(tabA);
    const tabB = await open(indexedDB);
    const scannerB = await Scanner.open({
      confirmations: 0n,
      keys: alice,
      domain,
      source: pool,
      store: tabB,
    });

    // Tab A saves two more pages; tab B, still on the old state, tries to save its own cut of the same blocks.
    pool.fund(alice, [[2n, usdcAsset]]);
    const scannerA = await scanWith(tabA);
    pool.fund(alice, [[3n, usdcAsset]]);
    await scannerA.sync();
    await expect(scannerB.sync()).rejects.toThrow(StoreConflictError);

    const reopened = await open(indexedDB);
    const state = await reopened.load();
    expect(state?.leaves).toEqual(
      pool.log.flatMap((e) => (e.type === 'commitment' ? [e.commitment] : [])),
    );
    expect((await scanWith(reopened)).balance(usdcAsset)).toBe(6n);
  });

  it('refuses a saved scan from a chain that was restarted, and starts clean once it is deleted', async () => {
    const indexedDB = new IDBFactory();
    const { store } = await scenario(indexedDB);
    store.close();
    const options = { confirmations: 0n, keys: alice, domain };

    // Same pool address and chain id, fewer blocks: the saved position is past the new head.
    const shorter = new FakeChain();
    shorter.fund(alice, [[1n, usdcAsset]]);
    const resumedShort = await Scanner.open({
      ...options,
      source: shorter,
      store: await open(indexedDB),
    });
    await expect(resumedShort.sync()).rejects.toThrow(StaleStoreError);

    // More blocks than before but a different history: the saved tree's root was never the pool's.
    const longer = new FakeChain();
    for (let i = 0; i < 6; i++) longer.fund(alice, [[1n, usdcAsset]]);
    const store2 = await open(indexedDB);
    const resumedLong = await Scanner.open({ ...options, source: longer, store: store2 });
    await expect(resumedLong.sync()).rejects.toThrow(StaleStoreError);
    store2.close();

    await IndexedDbStore.delete({ keys: alice, pool: POOL, indexedDB });
    const fresh = await Scanner.open({ ...options, source: shorter, store: await open(indexedDB) });
    expect(fresh.balance(usdcAsset)).toBe(0n);
    await fresh.sync();
    expect(fresh.balance(usdcAsset)).toBe(1n);
    expect(fresh.sent()).toEqual([]);
  });
});
