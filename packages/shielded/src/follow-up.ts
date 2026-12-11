import type { Scanner } from './scanner';
import type { SwapRecord } from './store';
import { PAYMENTS_PER_SEND } from './tx';
import type { FeeLaneTerms, PlannedPayment, PreparedTransaction, TransactionBuilder } from './tx';

/**
 * Lands one transaction that `prepare` builds and resolves once it is sent: from the user's wallet
 * (`async (prepare) => { await walletSubmitter(...).submit(await prepare()); }`) or through a relayer
 * (`(prepare) => relay.submit({ prepare, release: (tx) => builder.release(tx) })`). If it throws, the submitter
 * releases the prepared send's notes only when the send certainly never went out (RelayClient does this through
 * `release`); a send that may still land must keep its notes held, or a retry could pay the same recipients twice.
 */
export type SubmitPrepared = (
  prepare: (relay?: FeeLaneTerms) => Promise<PreparedTransaction>,
) => Promise<unknown>;

export interface FollowUpOptions {
  builder: TransactionBuilder;
  /** The scanner the builder uses; it is synced until each send is seen, so the next one can spend its change. */
  scanner: Scanner;
  /** The prepared swap, already submitted. */
  swap: PreparedTransaction;
  submit: SubmitPrepared;
  /** Time between scanner syncs while waiting for a transaction to show up. Default 2 s. */
  pollMs?: number;
  /** How long to wait for each transaction to show up. Default 10 minutes. */
  timeoutMs?: number;
  /** Called after each follow-up send is seen on chain. */
  onSent?: (paid: readonly PlannedPayment[]) => void;
}

/**
 * Some follow-up sends did not go through; `remaining` lists the recipients not seen paid, in order. `prepared` is a
 * send that may still land (submitted but not seen in time, or its submitter kept its notes held): its recipients are
 * in `remaining` but must not be paid again until it is seen spent or its deadline passes, so its notes stay held
 * until then. Without `prepared`, nothing for `remaining` can still land and a retry is safe.
 */
export class FollowUpError extends Error {
  override name = 'FollowUpError';
  constructor(
    message: string,
    readonly remaining: readonly PlannedPayment[],
    override readonly cause?: unknown,
    readonly prepared?: PreparedTransaction,
  ) {
    super(message);
  }
}

/**
 * Pays the recipients of a Private Swap that did not fit in its proof (ADR-0030 P4): waits until the scanner sees the
 * swap, then sends to them from this account's output-asset notes, PAYMENTS_PER_SEND recipients per private send,
 * one send at a time in the order entered, each tagged as a follow-up of the swap. Each send must be seen before the
 * next is built, since it spends the previous one's change.
 *
 * Provisional, as ADR-0030 leaves open any limit on the number of follow-up sends and how they are ordered and
 * retried: they go in the order entered, three recipients per send, and nothing is retried automatically. A failed
 * send stops the run with a FollowUpError naming the recipients still unpaid, so the app can ask before trying again.
 */
export async function payFollowUps(options: FollowUpOptions): Promise<SwapRecord> {
  const { builder, scanner, swap, submit } = options;
  if (swap.kind !== 'swap' || swap.swap === undefined) throw new Error('not a prepared swap');
  const { tokenOut, followUps } = swap.swap;

  try {
    await waitUntilSeen(options, swap);
  } catch (error) {
    throw new FollowUpError('the swap was not seen in time', followUps, error);
  }
  const record = scanner.swaps().find((s) => s.commitment === swap.commitments[0]);
  if (record === undefined) {
    throw new FollowUpError(
      'the swap was seen spent but is not among the swaps of this account',
      followUps,
    );
  }

  for (let first = 0; first < followUps.length; first += PAYMENTS_PER_SEND) {
    const batch = followUps.slice(first, first + PAYMENTS_PER_SEND);
    const failed = (error: unknown, prepared?: PreparedTransaction) =>
      new FollowUpError(
        `follow-up send ${first / PAYMENTS_PER_SEND + 1} failed`,
        followUps.slice(first),
        error,
        prepared,
      );
    let sent: PreparedTransaction | undefined;
    try {
      await submit(async (relay) => {
        sent = await builder.sendMany({
          payments: batch,
          token: tokenOut,
          ...(relay && { relay }),
          followUpOf: record.position,
        });
        return sent;
      });
    } catch (error) {
      if (sent === undefined) throw failed(error);
      // The submitter may have sent it before failing (no answer, a lost receipt): it counts as paid once seen spent.
      if (!(await isSeen(scanner, sent))) {
        const stillHeld = sent.spends.some((n) => builder.holds.has(n.nullifier));
        throw failed(error, stillHeld ? sent : undefined);
      }
      options.onSent?.(batch);
      continue;
    }
    if (sent === undefined) throw failed(new Error('submit did not prepare the send'));
    try {
      await waitUntilSeen(options, sent);
    } catch (error) {
      throw failed(error, sent);
    }
    options.onSent?.(batch);
  }
  return record;
}

/** Syncs once; true when every note the transaction spends shows as spent. A failed sync answers false. */
async function isSeen(scanner: Scanner, tx: PreparedTransaction): Promise<boolean> {
  try {
    await scanner.sync();
  } catch {
    return false;
  }
  const nullifiers = new Set(tx.spends.map((n) => n.nullifier));
  return !scanner.notes().some((n) => nullifiers.has(n.nullifier));
}

/** Syncs the scanner until every note the transaction spends shows as spent. */
async function waitUntilSeen(options: FollowUpOptions, tx: PreparedTransaction): Promise<void> {
  const { scanner } = options;
  const pollMs = options.pollMs ?? 2_000;
  const deadline = Date.now() + (options.timeoutMs ?? 600_000);
  const nullifiers = new Set(tx.spends.map((n) => n.nullifier));
  for (;;) {
    await scanner.sync();
    const pending = scanner.notes().some((n) => nullifiers.has(n.nullifier));
    if (!pending) return;
    if (Date.now() > deadline) throw new Error('the transaction did not show up in time');
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
