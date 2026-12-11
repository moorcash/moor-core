import type { Note } from '@moor/circuits';
import type { Address } from 'viem';

/** A note this account can spend, as found by the scanner. */
export interface OwnedNote {
  note: Note;
  /** Diversifier of the address it was sent to; the circuit needs it to recompute owner_d. */
  diversifier: Uint8Array;
  /** Leaf index in the pool's tree. */
  position: number;
  commitment: bigint;
  /** The nullifier a spend will publish; seeing it on chain marks the note spent. */
  nullifier: bigint;
  memo: Uint8Array;
  blockNumber: bigint;
  spent: boolean;
  /**
   * Set when someone else built the transaction that made this note: a payment to this account, not its own change,
   * deposit or swap output. `time` is that block's timestamp in seconds, when the event source reads it.
   */
  received?: boolean;
  time?: bigint;
}

/**
 * A payment this account sent to someone else, recovered from the output's outgoing ciphertext with the ovk. Change,
 * merges and deposits go to the account's own addresses and are not listed.
 */
export interface SentPayment {
  /** Leaf index of the recipient's note. */
  position: number;
  commitment: bigint;
  /** The recipient's MOOR address, encoded. */
  recipient: string;
  value: bigint;
  assetId: bigint;
  memo: Uint8Array;
  blockNumber: bigint;
  /** Block timestamp in seconds, when the event source can read it. */
  time?: bigint;
  /**
   * Set when the payment belongs to one of this account's Private Swaps: the swap's `position` (SwapRecord). The
   * recipients that fit in the swap's proof are paid in the swap itself; the rest by follow-up sends right after it
   * (ADR-0030 P4), which carry `followUp: true`.
   */
  swap?: number;
  followUp?: boolean;
}

/**
 * A Private Swap this account made, from the pool's SwapExecuted event (all public) and the account's own outputs.
 * Payments it made are SentPayments with `swap` set to this `position`.
 */
export interface SwapRecord {
  /** Leaf index of the swap's first proof output; identifies the swap. */
  position: number;
  /** Commitment of that first output, so a wallet can match the swap it prepared. */
  commitment: bigint;
  /** `address(0)` is the native coin. */
  tokenIn: Address;
  tokenOut: Address;
  /** What the router received, in tokenIn; the amount entered is amountIn + swapFee. */
  amountIn: bigint;
  swapFee: bigint;
  /** What the router paid, in tokenOut; at least minOut. */
  amountOut: bigint;
  /** The total of the proof's output-asset notes, public; amountOut - minOut became the surplus note. */
  minOut: bigint;
  /** What came back to this account's own notes in tokenOut: its in-proof note plus the surplus note. */
  kept: bigint;
  blockNumber: bigint;
  time?: bigint;
}

export interface ScanState {
  /** First block not yet scanned. */
  nextBlock: bigint;
  /** Every commitment of the pool, in leaf order: the local tree mirror is rebuilt from these. */
  leaves: readonly bigint[];
  notes: readonly OwnedNote[];
  sent: readonly SentPayment[];
  swaps: readonly SwapRecord[];
}

/** What one scanned page adds; a store applies it all or nothing. */
export interface ScanUpdate {
  nextBlock: bigint;
  leaves: readonly bigint[];
  notes: readonly OwnedNote[];
  /** Nullifiers of this account's notes that were spent in the page. */
  spent: readonly bigint[];
  sent: readonly SentPayment[];
  swaps: readonly SwapRecord[];
}

/** Nullifier -> ExtData.deadline of each note a built transaction holds until the scanner sees it spent. */
export type Holds = ReadonlyMap<bigint, bigint>;

/**
 * Where a scanner keeps its progress. Updates are append-only page by page, one atomic write each: MemoryStore for
 * tests and one-off sessions, IndexedDbStore (store-idb.ts) in the browser.
 */
export interface ShieldedStore {
  load(): Promise<ScanState | undefined>;
  apply(update: ScanUpdate): Promise<void>;
  /** The notes held by transactions built before a reload (TransactionBuilder's `holds`). */
  loadHolds(): Promise<Holds>;
  saveHolds(holds: Holds): Promise<void>;
}

export class MemoryStore implements ShieldedStore {
  private state:
    | {
        nextBlock: bigint;
        leaves: bigint[];
        notes: OwnedNote[];
        sent: SentPayment[];
        swaps: SwapRecord[];
      }
    | undefined;
  private holds = new Map<bigint, bigint>();

  load(): Promise<ScanState | undefined> {
    const { state } = this;
    return Promise.resolve(
      state && {
        nextBlock: state.nextBlock,
        leaves: [...state.leaves],
        notes: state.notes.map((n) => ({ ...n })),
        sent: state.sent.map((p) => ({ ...p })),
        swaps: state.swaps.map((s) => ({ ...s })),
      },
    );
  }

  apply(update: ScanUpdate): Promise<void> {
    const state = (this.state ??= { nextBlock: 0n, leaves: [], notes: [], sent: [], swaps: [] });
    state.nextBlock = update.nextBlock;
    for (const leaf of update.leaves) state.leaves.push(leaf);
    for (const note of update.notes) state.notes.push({ ...note });
    for (const payment of update.sent) state.sent.push({ ...payment });
    for (const swap of update.swaps) state.swaps.push({ ...swap });
    const spent = new Set(update.spent);
    for (const note of state.notes) if (spent.has(note.nullifier)) note.spent = true;
    return Promise.resolve();
  }

  loadHolds(): Promise<Holds> {
    return Promise.resolve(new Map(this.holds));
  }

  saveHolds(holds: Holds): Promise<void> {
    this.holds = new Map(holds);
    return Promise.resolve();
  }
}
