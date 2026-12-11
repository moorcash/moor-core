import {
  FEE_OUTPUT_SLOT,
  IncrementalMerkleTree,
  assetIdOf,
  nativeAssetId,
  nullifier as noteNullifier,
  outputRho,
} from '@moor/circuits';
import { getAddress, hexToBytes, zeroAddress } from 'viem';
import type { Address } from 'viem';

import { encodeAddress } from './address';
import { decryptNote, decryptOutgoing } from './encryption';
import { parseFollowUpMemo } from './follow-up-memo';
import { isOwnAddress } from './keys';
import type { ViewingKeys } from './keys';
import type { OwnedNote, ScanUpdate, SentPayment, ShieldedStore, SwapRecord } from './store';

/**
 * Pool.transact and Pool.swap both log, in this order: NullifierSpent x3 (main inputs, fee input), then (swap only)
 * SwapExecuted, then NoteCommitted x5 (main outputs 0 to 3, the fee output), then (swap with a surplus only)
 * SurplusNoteCommitted, the sixth leaf of the transaction.
 */
export const OUTPUTS_PER_TRANSACTION = 5;
/** Output index of a swap's surplus note: its rho is outputRho(nullifiers, 5) (proposal 5.2). */
export const SURPLUS_OUTPUT_INDEX = 5;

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
    })
  | (EventPosition & {
      type: 'swap';
      tokenIn: Address;
      tokenOut: Address;
      amountIn: bigint;
      amountOut: bigint;
      minOut: bigint;
      swapFee: bigint;
    })
  | (EventPosition & {
      type: 'surplus';
      leafIndex: number;
      commitment: bigint;
      value: bigint;
      assetId: bigint;
      ciphertext: Uint8Array;
    });

type SwapEvent = Extract<PoolEvent, { type: 'swap' }>;

/** One transaction being read from the log: its nullifiers fix the rho of each output. */
interface TransactionScan {
  nullifiers: [bigint, bigint, bigint];
  nextOutput: number;
  firstPosition: number;
  firstCommitment: bigint;
  blockNumber: bigint;
  blockTimestamp?: bigint;
  swap?: SwapEvent;
  /** Some output opened with this account's outgoing key: the account built the transaction. */
  mine: boolean;
  /** For a swap: the value that came back to this account's own notes in the output asset. */
  kept: bigint;
  /** Set by an own output whose memo carries the follow-up tag (follow-up-memo.ts). */
  followUpOf?: number;
  payments: SentPayment[];
  /** This account's notes among the outputs, marked `received` at the end when someone else built the transaction. */
  owned: OwnedNote[];
}

/** The scanner's view of the chain; `rpcEventSource` in rpc.ts reads it over JSON-RPC. */
export interface PoolEventSource {
  latestBlock(): Promise<bigint>;
  /** The pool's NullifierSpent, SwapExecuted, NoteCommitted and SurplusNoteCommitted events in [fromBlock, toBlock]. */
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
  swaps: SwapRecord[];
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
  private readonly swapRecords: SwapRecord[] = [];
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
    for (const swap of state?.swaps ?? []) scanner.swapRecords.push({ ...swap });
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
      swaps: [],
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
      result.swaps.push(...update.swaps);
      this.sentPayments.push(...update.sent);
      this.swapRecords.push(...update.swaps);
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

  /** This account's Private Swaps, oldest first. */
  swaps(): SwapRecord[] {
    return this.swapRecords.map((s) => ({ ...s }));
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
    const swaps: SwapRecord[] = [];
    let pending: bigint[] = [];
    let pendingSwap: SwapEvent | undefined;
    let current: TransactionScan | undefined;

    const finish = () => {
      if (current === undefined) return;
      const txn = current;
      current = undefined;
      if (!txn.mine) {
        for (const note of txn.owned) {
          note.received = true;
          if (txn.blockTimestamp !== undefined) note.time = txn.blockTimestamp;
        }
      }
      const swapPosition = txn.swap && txn.mine ? txn.firstPosition : undefined;
      for (const payment of txn.payments) {
        if (swapPosition !== undefined) payment.swap = swapPosition;
        else if (txn.followUpOf !== undefined) {
          payment.swap = txn.followUpOf;
          payment.followUp = true;
        }
        sent.push(payment);
      }
      if (txn.swap === undefined || !txn.mine) return;
      const { tokenIn, tokenOut, amountIn, amountOut, minOut, swapFee } = txn.swap;
      swaps.push({
        position: txn.firstPosition,
        commitment: txn.firstCommitment,
        tokenIn,
        tokenOut,
        amountIn,
        swapFee,
        amountOut,
        minOut,
        kept: txn.kept,
        blockNumber: txn.blockNumber,
        ...(txn.blockTimestamp !== undefined && { time: txn.blockTimestamp }),
      });
    };

    const insertLeaf = (leafIndex: number, commitment: bigint): number => {
      if (leafIndex !== this.tree.size) {
        throw new ScanIntegrityError(
          `expected leaf ${this.tree.size}, the pool logged leaf ${leafIndex}`,
        );
      }
      leaves.push(commitment);
      return this.tree.insert(commitment);
    };

    for (const event of ordered) {
      if (event.type === 'nullifier') {
        if (current !== undefined && current.nextOutput < OUTPUTS_PER_TRANSACTION) {
          throw new ScanIntegrityError('a nullifier was logged among the outputs of a transaction');
        }
        finish();
        if (pendingSwap !== undefined) {
          throw new ScanIntegrityError('a swap was logged without its outputs');
        }
        pending.push(event.nullifier);
        const mine = this.byNullifier.get(event.nullifier);
        if (mine !== undefined && !mine.spent) {
          mine.spent = true;
          spent.push(event.nullifier);
        }
        continue;
      }
      if (event.type === 'swap') {
        if (pending.length !== 3 || pendingSwap !== undefined) {
          throw new ScanIntegrityError('a swap was logged without its three nullifiers');
        }
        pendingSwap = event;
        continue;
      }
      if (event.type === 'surplus') {
        if (
          current?.swap === undefined ||
          pending.length !== 0 ||
          current.nextOutput !== OUTPUTS_PER_TRANSACTION
        ) {
          throw new ScanIntegrityError(
            `surplus leaf ${event.leafIndex} does not follow a swap's five outputs`,
          );
        }
        if (event.assetId !== this.assetOfToken(current.swap.tokenOut)) {
          throw new ScanIntegrityError(
            'a surplus note in another asset than the output of its swap',
          );
        }
        current.nextOutput = SURPLUS_OUTPUT_INDEX + 1;
        const position = insertLeaf(event.leafIndex, event.commitment);
        const rho = outputRho(current.nullifiers, SURPLUS_OUTPUT_INDEX);
        const opened = decryptNote(event.ciphertext, this.options.keys, {
          domain: this.options.domain,
          rho,
          commitment: event.commitment,
          value: event.value,
        });
        if (opened !== undefined) {
          current.mine = true;
          current.kept += opened.note.value;
          notes.push(this.own(opened, rho, position, event));
          current.owned.push(notes[notes.length - 1]!);
        }
        finish();
        continue;
      }

      if (pending.length === 3) {
        finish();
        current = {
          nullifiers: pending as [bigint, bigint, bigint],
          nextOutput: 0,
          firstPosition: event.leafIndex,
          firstCommitment: event.commitment,
          blockNumber: event.blockNumber,
          ...(event.blockTimestamp !== undefined && { blockTimestamp: event.blockTimestamp }),
          ...(pendingSwap !== undefined && { swap: pendingSwap }),
          mine: false,
          kept: 0n,
          payments: [],
          owned: [],
        };
        pending = [];
        pendingSwap = undefined;
      } else if (
        pending.length !== 0 ||
        current === undefined ||
        current.nextOutput >= OUTPUTS_PER_TRANSACTION
      ) {
        throw new ScanIntegrityError(
          `leaf ${event.leafIndex} does not follow its transaction's three nullifiers`,
        );
      }
      const outputIndex = current.nextOutput++;
      const position = insertLeaf(event.leafIndex, event.commitment);
      const rho = outputRho(current.nullifiers, outputIndex);
      const context = { domain: this.options.domain, rho, commitment: event.commitment };
      this.readOwnOutput(current, event, context, position, outputIndex);
      const opened = decryptNote(event.ciphertext, this.options.keys, context);
      // Zero-value outputs are the change slots and dummies every proof carries; they cannot pay for anything.
      if (opened === undefined || opened.note.value === 0n) continue;
      const owned = this.own(opened, rho, position, event);
      notes.push(owned);
      current.owned.push(owned);
    }
    if (pending.length !== 0 || pendingSwap !== undefined) {
      throw new ScanIntegrityError('a page ended with nullifiers that no commitment followed');
    }
    if (current !== undefined && current.nextOutput < OUTPUTS_PER_TRANSACTION) {
      throw new ScanIntegrityError('a page ended inside a transaction');
    }
    finish();
    return { nextBlock, leaves, notes, spent, sent, swaps };
  }

  private own(
    opened: NonNullable<ReturnType<typeof decryptNote>>,
    rho: bigint,
    position: number,
    event: { commitment: bigint; blockNumber: bigint },
  ): OwnedNote {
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
    return owned;
  }

  /**
   * Opens an output with the outgoing viewing key. One that opens was made by this account: a payment to another
   * address, or its own change, whose memo may carry the follow-up tag. Zero-value slots carry nothing to list.
   */
  private readOwnOutput(
    txn: TransactionScan,
    event: { ciphertext: Uint8Array; blockNumber: bigint; blockTimestamp?: bigint },
    context: { domain: bigint; rho: bigint; commitment: bigint },
    position: number,
    outputIndex: number,
  ): void {
    const { keys } = this.options;
    const out = decryptOutgoing(event.ciphertext, keys, context);
    if (out === undefined) return;
    txn.mine = true;
    if (isOwnAddress(keys, out.recipient)) {
      // The fee-lane change is always native and always ours, so it would count as proceeds of a swap into the native coin.
      if (
        txn.swap &&
        outputIndex !== FEE_OUTPUT_SLOT &&
        out.note.assetId === this.assetOfToken(txn.swap.tokenOut)
      ) {
        txn.kept += out.note.value;
      }
      const followUpOf = parseFollowUpMemo(out.memo);
      if (followUpOf !== undefined) txn.followUpOf ??= followUpOf;
      return;
    }
    if (out.note.value === 0n) return;
    txn.payments.push({
      position,
      commitment: context.commitment,
      recipient: encodeAddress(out.recipient),
      value: out.note.value,
      assetId: out.note.assetId,
      memo: out.memo,
      blockNumber: event.blockNumber,
      // Never a per-payment block lookup: which blocks a wallet asks about would tell the RPC which sends are its own.
      ...(event.blockTimestamp !== undefined && { time: event.blockTimestamp }),
    });
  }

  private assetOfToken(token: Address): bigint {
    const { chainFamily, chainId } = this.options.keys.chain;
    return getAddress(token) === zeroAddress
      ? nativeAssetId(chainFamily, chainId)
      : assetIdOf(chainFamily, chainId, hexToBytes(getAddress(token)));
  }

  private track(note: OwnedNote): void {
    this.owned.push(note);
    this.byNullifier.set(note.nullifier, note);
  }
}
