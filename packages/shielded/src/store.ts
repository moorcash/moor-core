import type { Note } from '@moor/circuits';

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
}

export interface ScanState {
  /** First block not yet scanned. */
  nextBlock: bigint;
  /** Every commitment of the pool, in leaf order: the local tree mirror is rebuilt from these. */
  leaves: readonly bigint[];
  notes: readonly OwnedNote[];
}

/** What one scanned page adds; a store applies it all or nothing. */
export interface ScanUpdate {
  nextBlock: bigint;
  leaves: readonly bigint[];
  notes: readonly OwnedNote[];
  /** Nullifiers of this account's notes that were spent in the page. */
  spent: readonly bigint[];
}

/**
 * Where a scanner keeps its progress. Updates are append-only page by page, which maps onto one IndexedDB
 * transaction per page; only the in-memory store exists so far.
 */
export interface ShieldedStore {
  load(): Promise<ScanState | undefined>;
  apply(update: ScanUpdate): Promise<void>;
}

export class MemoryStore implements ShieldedStore {
  private state: { nextBlock: bigint; leaves: bigint[]; notes: OwnedNote[] } | undefined;

  load(): Promise<ScanState | undefined> {
    const { state } = this;
    return Promise.resolve(
      state && {
        nextBlock: state.nextBlock,
        leaves: [...state.leaves],
        notes: state.notes.map((n) => ({ ...n })),
      },
    );
  }

  apply(update: ScanUpdate): Promise<void> {
    const state = (this.state ??= { nextBlock: 0n, leaves: [], notes: [] });
    state.nextBlock = update.nextBlock;
    for (const leaf of update.leaves) state.leaves.push(leaf);
    for (const note of update.notes) state.notes.push({ ...note });
    const spent = new Set(update.spent);
    for (const note of state.notes) if (spent.has(note.nullifier)) note.spent = true;
    return Promise.resolve();
  }
}
