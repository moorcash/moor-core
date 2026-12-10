import { IncrementalMerkleTree, nullifier as noteNullifier, outputRho } from '@moor/circuits';

import { encodeAddress } from './address';
import { decryptNote, decryptOutgoing } from './encryption';
import { isOwnAddress } from './keys';
import type { ViewingKeys } from './keys';
import type { OwnedNote, ScanUpdate, SentPayment, ShieldedStore } from './store';

/** Pool.transact emits, in this order: NullifierSpent x3 (main inputs, fee input), then NoteCommitted x3. */
export const OUTPUTS_PER_TRANSACTION = 3;

interface EventPosition {
  blockNumber: bigint;
  logIndex: number;
  /** Seconds; nodes that return it in eth_getLogs (geth, reth, anvil) let sent payments carry their time. */
  blockTimestamp?: bigint;
}

export type PoolEvent =
  | (EventPosition & { type: 'nullifier'; nullifier: bigint })
  | (EventPosition & {
      type: 'commitment';
      leafIndex: number;
      commitment: bigint;
      ciphertext: Uint8Array;
    });

/** The scanner's view of the chain; `rpcEventSource` in rpc.ts reads it over JSON-RPC. */
export interface PoolEventSource {
  latestBlock(): Promise<bigint>;
  /** The pool's NullifierSpent and NoteCommitted events in [fromBlock, toBlock]. */
  events(fromBlock: bigint, toBlock: bigint): Promise<PoolEvent[]>;
  /** When present, the scanner checks its mirror's root against the pool before saving each page. */
  isKnownRoot?(root: bigint): Promise<boolean>;
}

/** Ten blocks is about 20 s on Base: balances lag slightly but a shallow reorg never reaches a saved page. */
export const DEFAULT_CONFIRMATIONS = 10n;

export interface ScannerOptions {
  keys: ViewingKeys;
  domain: bigint;
  source: PoolEventSource;
  store: ShieldedStore;
  /** The pool's deployment block; nothing before it needs reading. */
  startBlock?: bigint;
  /** Blocks per eth_getLogs request; public RPCs often refuse more than a few thousand. */
  pageSize?: bigint;
  /**
   * Blocks to stay behind the head (default {@link DEFAULT_CONFIRMATIONS}). A saved page is never rewound, so a reorg
   * deeper than this needs a rescan from a fresh store. Pass 0n only for a chain that cannot reorg, such as a local node.
   */
  confirmations?: bigint;
}

export interface SyncResult {
  fromBlock: bigint;
  toBlock: bigint;
  found: OwnedNote[];
  spent: OwnedNote[];
  sent: SentPayment[];
}

export class ScanIntegrityError extends Error {
  override name = 'ScanIntegrityError';
}

/** The saved scan is not of this chain, e.g. a local node restarted with the pool redeployed at the same address. */
export class StaleStoreError extends Error {
  override name = 'StaleStoreError';
}

/**
 * Follows one pool: mirrors its note tree, trial-decrypts every output with the account's incoming viewing key
 * (one scalar multiplication each, no view tag), and marks notes spent when their nullifier appears. A wrong or
 * missing event makes the mirror disagree with the pool, so the scanner stops instead of building on it. A page is
 * checked before it is saved, so the store never holds it; reopen the scanner from the store to retry.
 */
export class Scanner {
  readonly tree = new IncrementalMerkleTree();
  private readonly owned: OwnedNote[] = [];
  private readonly byNullifier = new Map<bigint, OwnedNote>();
  private readonly sentPayments: SentPayment[] = [];
  private nextBlock: bigint;
  /** Set once a page fails: the in-memory tree and notes may hold that page, the store does not. */
  private failed = false;
  /** Whether a scan resumed from the store has been matched against the chain once. */
  private storeChecked = false;

  private constructor(
    private readonly options: ScannerOptions,
    nextBlock: bigint,
  ) {
    this.nextBlock = nextBlock;
  }

  static async open(options: ScannerOptions): Promise<Scanner> {
    const state = await options.store.load();
    const scanner = new Scanner(options, state?.nextBlock ?? options.startBlock ?? 0n);
    for (const leaf of state?.leaves ?? []) scanner.tree.insert(leaf);
    for (const note of state?.notes ?? []) scanner.track({ ...note });
    for (const payment of state?.sent ?? []) scanner.sentPayments.push({ ...payment });
    return scanner;
  }

  get keys(): ViewingKeys {
    return this.options.keys;
  }

  get domain(): bigint {
    return this.options.domain;
  }

  /** Scans up to `latest - confirmations` (or `toBlock`), one page at a time, saving each page once it checks out. */
  async sync(toBlock?: bigint): Promise<SyncResult> {
    if (this.failed) {
      throw new ScanIntegrityError('this scanner stopped on a bad page; reopen it from the store');
    }
    const { source, store } = this.options;
    const pageSize = this.options.pageSize ?? 2_000n;
    if (!this.storeChecked) {
      await this.checkResumedScan();
      this.storeChecked = true;
    }
    const head =
      toBlock ??
      (await source.latestBlock()) - (this.options.confirmations ?? DEFAULT_CONFIRMATIONS);
    const last = head < this.nextBlock - 1n ? this.nextBlock - 1n : head;
    const result: SyncResult = {
      fromBlock: this.nextBlock,
      toBlock: last,
      found: [],
      spent: [],
      sent: [],
    };
    while (this.nextBlock <= last) {
      const pageEnd = this.nextBlock + pageSize - 1n < last ? this.nextBlock + pageSize - 1n : last;
      const events = await source.events(this.nextBlock, pageEnd);
      let update: ScanUpdate;
      try {
        update = this.applyPage(events, pageEnd + 1n);
        // Every block ends on a whole transaction, so the root after a page is one the pool has had (it keeps them
        // all). Checking before saving keeps a short eth_getLogs answer out of the store.
        if (
          update.leaves.length > 0 &&
          source.isKnownRoot &&
          !(await source.isKnownRoot(this.tree.root))
        ) {
          throw new ScanIntegrityError('the local tree root is not a root the pool has had');
        }
      } catch (error) {
        this.failed = true;
        throw error;
      }
      // The mirror already holds this page; a store that refuses it (another tab saved first) leaves them apart.
      await store.apply(update).catch((error: unknown) => {
        this.failed = true;
        throw error;
      });
      result.found.push(...update.notes);
      result.spent.push(...update.spent.map((nf) => this.byNullifier.get(nf)!));
      result.sent.push(...update.sent);
      this.sentPayments.push(...update.sent);
      this.nextBlock = pageEnd + 1n;
    }
    return result;
  }

  /**
   * A saved scan past the chain's head, or a mirror root the pool never had, means the store belongs to another
   * chain. Asks only the head and one root, the same for every wallet, so nothing here depends on what decrypted.
   */
  private async checkResumedScan(): Promise<void> {
    const { source, startBlock = 0n } = this.options;
    if (this.nextBlock <= startBlock) return;
    const stale =
      this.nextBlock - 1n > (await source.latestBlock()) ||
      (this.tree.size > 0 && source.isKnownRoot && !(await source.isKnownRoot(this.tree.root)));
    if (stale) {
      throw new StaleStoreError(
        'the saved scan does not match this chain; delete it and scan again',
      );
    }
  }

  notes(options: { includeSpent?: boolean } = {}): OwnedNote[] {
    return this.owned.filter((n) => options.includeSpent || !n.spent);
  }

  /** Payments this account sent to other addresses, oldest first. */
  sent(): SentPayment[] {
    return this.sentPayments.map((p) => ({ ...p }));
  }

  /** Unspent value per asset id. */
  balances(): Map<bigint, bigint> {
    const totals = new Map<bigint, bigint>();
    for (const { note } of this.notes()) {
      totals.set(note.assetId, (totals.get(note.assetId) ?? 0n) + note.value);
    }
    return totals;
  }

  balance(assetId: bigint): bigint {
    return this.balances().get(assetId) ?? 0n;
  }

  private applyPage(events: PoolEvent[], nextBlock: bigint): ScanUpdate {
    const ordered = [...events].sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? a.logIndex - b.logIndex
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    );
    const leaves: bigint[] = [];
    const notes: OwnedNote[] = [];
    const spent: bigint[] = [];
    const sent: SentPayment[] = [];
    let pending: bigint[] = [];
    let transactionNullifiers: bigint[] = [];

    for (const event of ordered) {
      if (event.type === 'nullifier') {
        pending.push(event.nullifier);
        const mine = this.byNullifier.get(event.nullifier);
        if (mine !== undefined && !mine.spent) {
          mine.spent = true;
          spent.push(event.nullifier);
        }
        continue;
      }
      if (event.leafIndex !== this.tree.size) {
        throw new ScanIntegrityError(
          `expected leaf ${this.tree.size}, the pool logged leaf ${event.leafIndex}`,
        );
      }
      const outputIndex = event.leafIndex % OUTPUTS_PER_TRANSACTION;
      if (outputIndex === 0) {
        if (pending.length !== OUTPUTS_PER_TRANSACTION) {
          throw new ScanIntegrityError(
            `leaf ${event.leafIndex} does not follow its transaction's three nullifiers`,
          );
        }
        transactionNullifiers = pending;
        pending = [];
      }
      const position = this.tree.insert(event.commitment);
      leaves.push(event.commitment);

      const rho = outputRho(transactionNullifiers as [bigint, bigint, bigint], outputIndex);
      const context = { domain: this.options.domain, rho, commitment: event.commitment };
      const payment = this.openSent(event.ciphertext, context, position, event.blockNumber);
      if (payment) {
        // Never a per-payment block lookup: which blocks a wallet asks about would tell the RPC which sends are its own.
        if (event.blockTimestamp !== undefined) payment.time = event.blockTimestamp;
        sent.push(payment);
      }
      const opened = decryptNote(event.ciphertext, this.options.keys, context);
      // Zero-value outputs are the change slots and dummies every proof carries; they cannot pay for anything.
      if (opened === undefined || opened.note.value === 0n) continue;
      const owned: OwnedNote = {
        note: opened.note,
        diversifier: opened.diversifier,
        position,
        commitment: event.commitment,
        nullifier: noteNullifier(this.options.domain, this.options.keys.nk, rho, BigInt(position)),
        memo: opened.memo,
        blockNumber: event.blockNumber,
        spent: false,
      };
      this.track(owned);
      notes.push(owned);
    }
    if (pending.length !== 0) {
      throw new ScanIntegrityError('a page ended with nullifiers that no commitment followed');
    }
    return { nextBlock, leaves, notes, spent, sent };
  }

  /**
   * An output this account encrypted to another address. Its own change and merges open too but go to its own
   * addresses, and the zero-value slots carry nothing, so neither is a payment.
   */
  private openSent(
    ciphertext: Uint8Array,
    context: { domain: bigint; rho: bigint; commitment: bigint },
    position: number,
    blockNumber: bigint,
  ): SentPayment | undefined {
    const { keys } = this.options;
    const out = decryptOutgoing(ciphertext, keys, context);
    if (out === undefined || out.note.value === 0n || isOwnAddress(keys, out.recipient)) {
      return undefined;
    }
    return {
      position,
      commitment: context.commitment,
      recipient: encodeAddress(out.recipient),
      value: out.note.value,
      assetId: out.note.assetId,
      memo: out.memo,
      blockNumber,
    };
  }

  private track(note: OwnedNote): void {
    this.owned.push(note);
    this.byNullifier.set(note.nullifier, note);
  }
}
