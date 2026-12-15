import { bigIntToBytesLE } from '@moor/circuits';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { blake2b } from '@noble/hashes/blake2';
import { randomBytes } from '@noble/hashes/utils';
import type { Address } from 'viem';

import { concatBytes, fromHex, toHex } from './bytes';
import type { ViewingKeys } from './keys';
import type {
  Holds,
  OwnedNote,
  ScanState,
  ScanUpdate,
  SentPayment,
  ShieldedStore,
  SwapRecord,
} from './store';

/**
 * Schema of the IndexedDB database; each step in MIGRATIONS takes a database from one version to the next, so a
 * database written by an older app is upgraded in place on open. A database from a newer app is refused.
 *
 * Version 2 (ADR-0030) clears everything version 1 saved and starts a clean scan: version 1 held notes under the
 * Sponge6 commitment with three outputs per transaction, which no pool of the nested-commitment design can hold, so
 * nothing in it could be spent there. Holds are cleared with it.
 *
 * Version 3 (ADR-0034) clears everything again: notes now carry a deposit label inside P, so no note saved before it
 * opens under the labelled commitment, and the pool it came from runs the old circuit.
 */
export const STORE_SCHEMA_VERSION = 3;

/** Format byte of every sealed record; a record with another one is refused rather than misread. */
const RECORD_VERSION = 1;
const NONCE_BYTES = 24;
const LEAF_BYTES = 32;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const STORE_KEY_PERSONALIZATION = encoder.encode('MOOR_v1_StoreKey');
const DB_NAME_PERSONALIZATION = encoder.encode('MOOR_v1_StoreDB_');
const ID_PERSONALIZATION = encoder.encode('MOOR_v1_StoreId_');

const META = 'meta';
const LEAVES = 'leaves';
const NOTES = 'notes';
const SPENT = 'spent';
const SENT = 'sent';
const SWAPS = 'swaps';
const ALL_STORES = [META, LEAVES, NOTES, SPENT, SENT, SWAPS];

const MIGRATIONS: ((db: IDBDatabase) => void)[] = [
  (db) => {
    db.createObjectStore(META);
    db.createObjectStore(LEAVES);
    db.createObjectStore(NOTES);
    db.createObjectStore(SPENT);
    db.createObjectStore(SENT);
  },
  (db) => {
    for (const name of [META, LEAVES, NOTES, SPENT, SENT]) {
      db.deleteObjectStore(name);
      db.createObjectStore(name);
    }
    db.createObjectStore(SWAPS);
  },
  (db) => {
    for (const name of ALL_STORES) {
      db.deleteObjectStore(name);
      db.createObjectStore(name);
    }
  },
];

export class StoreError extends Error {
  override name = 'StoreError';
}

/** Another tab on the same account saved pages after this instance read the store; reopening it picks them up. */
export class StoreConflictError extends StoreError {
  override name = 'StoreConflictError';
}

export interface IndexedDbStoreOptions {
  /** The account's viewing keys; the store's name and its encryption key both come from them. */
  keys: Pick<ViewingKeys, 'chain' | 'ivk' | 'ovk'>;
  pool: Address;
  /** Defaults to the global `indexedDB`; tests pass their own. */
  indexedDB?: IDBFactory;
}

interface Scan {
  nextBlock: bigint;
  leafCount: number;
}

/**
 * The scanner's progress in IndexedDB, one database per account and pool, so a reload resumes from the last scanned
 * block instead of reading the pool again from its deployment.
 *
 * What is kept: the pool's leaves (public, the same for everyone, stored as they are), and sealed records for the
 * scan position, this account's notes, its sent payments and the holds of transactions in flight. The spent set is
 * kept as record ids only. Spending keys are never stored: the app derives every key again from the wallet signature
 * each session, and this store needs only the viewing keys.
 *
 * Sealing: XChaCha20-Poly1305 with a random 24-byte nonce under k = BLAKE2b-256(personal "MOOR_v1_StoreKey",
 * ovk || ivk (32 B LE) || "chainFamily:chainId:pool"). Each record binds its object store and id as associated data,
 * so records cannot be swapped between slots unnoticed. Record ids are keyed BLAKE2b hashes (of the nullifier for
 * notes, of the leaf position for sent payments), and the database name is BLAKE2b-128 keyed with k, so neither the
 * names nor the keys say which notes or which account they belong to. Anyone holding the viewing keys can read the
 * store, which matches what those keys already reveal on chain.
 */
export class IndexedDbStore implements ShieldedStore {
  private scan: Scan | undefined;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly key: Uint8Array,
    /** The database name, derived from the account's keys and the pool. */
    readonly name: string,
  ) {
    // Another tab upgrading or deleting the database: let it, this instance stops working.
    db.onversionchange = () => db.close();
  }

  static async open(options: IndexedDbStoreOptions): Promise<IndexedDbStore> {
    const factory = options.indexedDB ?? globalThis.indexedDB;
    if (!factory) throw new StoreError('IndexedDB is not available here');
    const key = storeKey(options);
    const name = databaseName(key);
    const db = await openDatabase(factory, name);
    const store = new IndexedDbStore(db, key, name);
    store.scan = await store.readScan();
    return store;
  }

  /** Deletes the account's database for this pool, e.g. to rescan from the pool's deployment. */
  static async delete(options: IndexedDbStoreOptions): Promise<void> {
    const factory = options.indexedDB ?? globalThis.indexedDB;
    await request(factory.deleteDatabase(databaseName(storeKey(options))));
  }

  close(): void {
    this.db.close();
  }

  async load(): Promise<ScanState | undefined> {
    const tx = this.db.transaction(ALL_STORES, 'readonly');
    const [
      scanRecord,
      leafKeys,
      leafChunks,
      noteIds,
      notes,
      spentIds,
      sentIds,
      sent,
      swapIds,
      swaps,
    ] = await Promise.all([
      request<unknown>(tx.objectStore(META).get('scan')),
      request(tx.objectStore(LEAVES).getAllKeys()),
      request(tx.objectStore(LEAVES).getAll()),
      request(tx.objectStore(NOTES).getAllKeys()),
      request(tx.objectStore(NOTES).getAll()),
      request(tx.objectStore(SPENT).getAllKeys()),
      request(tx.objectStore(SENT).getAllKeys()),
      request(tx.objectStore(SENT).getAll()),
      request(tx.objectStore(SWAPS).getAllKeys()),
      request(tx.objectStore(SWAPS).getAll()),
    ]);
    if (scanRecord === undefined) return undefined;
    const scan = decodeScan(this.open(META, 'scan', scanRecord));

    const leaves: bigint[] = [];
    leafChunks.forEach((chunk, i) => {
      if (leafKeys[i] !== leaves.length || !(chunk instanceof Uint8Array)) {
        throw new StoreError('the stored leaves are not contiguous');
      }
      for (let at = 0; at < chunk.length; at += LEAF_BYTES) {
        leaves.push(leBytesToBigInt(chunk.subarray(at, at + LEAF_BYTES)));
      }
    });
    if (leaves.length !== scan.leafCount) {
      throw new StoreError(`expected ${scan.leafCount} stored leaves, found ${leaves.length}`);
    }

    const spent = new Set(spentIds.map(idOf));
    // Each record is sealed to its own id, and the id is a keyed hash of what the record holds: both are checked.
    const owned = notes.map((record, i) => {
      const id = idOf(noteIds[i]);
      const note = decodeNote(this.open(NOTES, id, record));
      if (noteId(this.key, note.nullifier) !== id)
        throw new StoreError('a note record is misplaced');
      return { ...note, spent: spent.has(id) };
    });
    const payments = sent.map((record, i) => {
      const id = idOf(sentIds[i]);
      const payment = decodeSent(this.open(SENT, id, record));
      if (sentId(this.key, payment.position) !== id) {
        throw new StoreError('a sent record is misplaced');
      }
      return payment;
    });
    const swapRecords = swaps.map((record, i) => {
      const id = idOf(swapIds[i]);
      const swap = decodeSwap(this.open(SWAPS, id, record));
      if (swapId(this.key, swap.position) !== id)
        throw new StoreError('a swap record is misplaced');
      return swap;
    });
    owned.sort((a, b) => a.position - b.position);
    payments.sort((a, b) => a.position - b.position);
    swapRecords.sort((a, b) => a.position - b.position);
    return {
      nextBlock: scan.nextBlock,
      leaves,
      notes: owned,
      sent: payments,
      swaps: swapRecords,
    };
  }

  async apply(update: ScanUpdate): Promise<void> {
    const before = this.scan ?? { nextBlock: 0n, leafCount: 0 };
    const scan: Scan = {
      nextBlock: update.nextBlock,
      leafCount: before.leafCount + update.leaves.length,
    };
    const tx = this.db.transaction(ALL_STORES, 'readwrite');
    // Another tab on the same account may have saved pages cut at other block boundaries since this instance read
    // the store; writing on top of them would leave overlapping leaf chunks. Same transaction, so nothing slips in.
    const stored = await request<unknown>(tx.objectStore(META).get('scan'));
    const current = stored === undefined ? undefined : decodeScan(this.open(META, 'scan', stored));
    if (
      current?.nextBlock !== this.scan?.nextBlock ||
      current?.leafCount !== this.scan?.leafCount
    ) {
      tx.abort();
      throw new StoreConflictError('the store was updated in another tab; reopen it');
    }
    tx.objectStore(META).put(this.seal(META, 'scan', encodeScan(scan)), 'scan');
    if (update.leaves.length > 0) {
      const chunk = concatBytes(...update.leaves.map((leaf) => bigIntToBytesLE(leaf, LEAF_BYTES)));
      tx.objectStore(LEAVES).put(chunk, before.leafCount);
    }
    for (const note of update.notes) {
      const id = noteId(this.key, note.nullifier);
      tx.objectStore(NOTES).put(this.seal(NOTES, id, encodeNote(note)), id);
      if (note.spent) tx.objectStore(SPENT).put(true, id);
    }
    for (const nf of update.spent) tx.objectStore(SPENT).put(true, noteId(this.key, nf));
    for (const payment of update.sent) {
      const id = sentId(this.key, payment.position);
      tx.objectStore(SENT).put(this.seal(SENT, id, encodeSent(payment)), id);
    }
    for (const swap of update.swaps) {
      const id = swapId(this.key, swap.position);
      tx.objectStore(SWAPS).put(this.seal(SWAPS, id, json(swap)), id);
    }
    await done(tx);
    this.scan = scan;
  }

  async loadHolds(): Promise<Holds> {
    const tx = this.db.transaction(META, 'readonly');
    const record = await request<unknown>(tx.objectStore(META).get('holds'));
    if (record === undefined) return new Map();
    const entries = JSON.parse(decoder.decode(this.open(META, 'holds', record))) as [
      string,
      string,
    ][];
    return new Map(entries.map(([nf, deadline]) => [BigInt(nf), BigInt(deadline)]));
  }

  async saveHolds(holds: Holds): Promise<void> {
    const entries = [...holds].map(([nf, deadline]) => [nf.toString(), deadline.toString()]);
    const tx = this.db.transaction(META, 'readwrite');
    tx.objectStore(META).put(
      this.seal(META, 'holds', encoder.encode(JSON.stringify(entries))),
      'holds',
    );
    await done(tx);
  }

  private async readScan(): Promise<Scan | undefined> {
    const tx = this.db.transaction(META, 'readonly');
    const record = await request<unknown>(tx.objectStore(META).get('scan'));
    return record === undefined ? undefined : decodeScan(this.open(META, 'scan', record));
  }

  private seal(store: string, id: string, plaintext: Uint8Array): Uint8Array {
    const nonce = randomBytes(NONCE_BYTES);
    const sealed = xchacha20poly1305(this.key, nonce, aad(store, id)).encrypt(plaintext);
    return concatBytes(Uint8Array.of(RECORD_VERSION), nonce, sealed);
  }

  private open(store: string, id: string, record: unknown): Uint8Array {
    if (!(record instanceof Uint8Array) || record.length < 1 + NONCE_BYTES) {
      throw new StoreError(`a ${store} record is malformed`);
    }
    if (record[0] !== RECORD_VERSION) {
      throw new StoreError(
        `a ${store} record has format ${record[0]}, this app reads ${RECORD_VERSION}`,
      );
    }
    try {
      return xchacha20poly1305(
        this.key,
        record.subarray(1, 1 + NONCE_BYTES),
        aad(store, id),
      ).decrypt(record.subarray(1 + NONCE_BYTES));
    } catch {
      throw new StoreError(`a ${store} record does not open with this account's keys`);
    }
  }
}

function storeKey({ keys, pool }: IndexedDbStoreOptions): Uint8Array {
  const scope = `${keys.chain.chainFamily}:${keys.chain.chainId}:${pool.toLowerCase()}`;
  return blake2b(concatBytes(keys.ovk, bigIntToBytesLE(keys.ivk, 32), encoder.encode(scope)), {
    dkLen: 32,
    personalization: STORE_KEY_PERSONALIZATION,
  });
}

function databaseName(key: Uint8Array): string {
  const digest = blake2b(encoder.encode('database'), {
    key,
    dkLen: 16,
    personalization: DB_NAME_PERSONALIZATION,
  });
  return `moor-shielded-${toHex(digest).slice(2)}`;
}

function keyedId(key: Uint8Array, label: string, value: Uint8Array): string {
  return toHex(
    blake2b(concatBytes(encoder.encode(label), value), {
      key,
      dkLen: 16,
      personalization: ID_PERSONALIZATION,
    }),
  ).slice(2);
}

const noteId = (key: Uint8Array, nf: bigint) => keyedId(key, 'note', bigIntToBytesLE(nf, 32));
const sentId = (key: Uint8Array, position: number) =>
  keyedId(key, 'sent', bigIntToBytesLE(BigInt(position), 8));
const swapId = (key: Uint8Array, position: number) =>
  keyedId(key, 'swap', bigIntToBytesLE(BigInt(position), 8));

function idOf(key: IDBValidKey | undefined): string {
  if (typeof key !== 'string') throw new StoreError('a record has an unexpected key');
  return key;
}

const aad = (store: string, id: string) => encoder.encode(`${store}/${id}`);

function leBytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
}

const json = (value: unknown) =>
  encoder.encode(
    JSON.stringify(value, (_, v: unknown) =>
      typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? toHex(v) : v,
    ),
  );
const parse = (bytes: Uint8Array) => JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
const big = (v: unknown) => BigInt(v as string);
const bytes = (v: unknown) => fromHex(v as string);

function encodeScan(scan: Scan): Uint8Array {
  return json(scan);
}

function decodeScan(plaintext: Uint8Array): Scan {
  const v = parse(plaintext);
  return { nextBlock: big(v.nextBlock), leafCount: Number(v.leafCount) };
}

function encodeNote(owned: OwnedNote): Uint8Array {
  const { spent: _spent, ...rest } = owned;
  return json(rest);
}

function decodeNote(plaintext: Uint8Array): Omit<OwnedNote, 'spent'> {
  const v = parse(plaintext);
  const note = v.note as Record<string, unknown>;
  return {
    note: {
      value: big(note.value),
      assetId: big(note.assetId),
      owner: big(note.owner),
      rho: big(note.rho),
      rseed: bytes(note.rseed),
      label: big(note.label),
    },
    diversifier: bytes(v.diversifier),
    position: Number(v.position),
    commitment: big(v.commitment),
    nullifier: big(v.nullifier),
    memo: bytes(v.memo),
    blockNumber: big(v.blockNumber),
    ...(v.received === true ? { received: true } : {}),
    ...(v.time === undefined ? {} : { time: big(v.time) }),
  };
}

function encodeSent(payment: SentPayment): Uint8Array {
  return json(payment);
}

function decodeSent(plaintext: Uint8Array): SentPayment {
  const v = parse(plaintext);
  return {
    position: Number(v.position),
    commitment: big(v.commitment),
    recipient: String(v.recipient),
    value: big(v.value),
    assetId: big(v.assetId),
    memo: bytes(v.memo),
    blockNumber: big(v.blockNumber),
    ...(v.time === undefined ? {} : { time: big(v.time) }),
    ...(v.swap === undefined ? {} : { swap: Number(v.swap) }),
    ...(v.followUp === undefined ? {} : { followUp: v.followUp === true }),
  };
}

function decodeSwap(plaintext: Uint8Array): SwapRecord {
  const v = parse(plaintext);
  return {
    position: Number(v.position),
    commitment: big(v.commitment),
    tokenIn: String(v.tokenIn) as SwapRecord['tokenIn'],
    tokenOut: String(v.tokenOut) as SwapRecord['tokenOut'],
    amountIn: big(v.amountIn),
    swapFee: big(v.swapFee),
    amountOut: big(v.amountOut),
    minOut: big(v.minOut),
    kept: big(v.kept),
    blockNumber: big(v.blockNumber),
    ...(v.time === undefined ? {} : { time: big(v.time) }),
  };
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new StoreError('IndexedDB request failed'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new StoreError('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new StoreError('IndexedDB transaction failed'));
  });
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, STORE_SCHEMA_VERSION);
    req.onupgradeneeded = (event) => {
      for (let version = event.oldVersion; version < STORE_SCHEMA_VERSION; version++) {
        MIGRATIONS[version]!(req.result);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      const error = req.error;
      reject(
        error?.name === 'VersionError'
          ? new StoreError('this saved data was written by a newer version of the app')
          : (error ?? new StoreError('IndexedDB did not open')),
      );
    };
    req.onblocked = () =>
      reject(new StoreError('another tab holds an older version of the store open'));
  });
}
