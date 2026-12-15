import { useState } from 'react';
import { useSession, type NewActivity } from './session';
import { relayerOf, type ChainId } from './market';
import type { Relay } from '../swap/privacy';
import type { Done, LocalPool, LocalRelay, LocalToken } from '../private/localPool';

/** A relayer charging more than the fee the user accepted, waiting for a yes or no (RelayClient's confirmFeeIncrease). */
export type FeeAsk = {
  previousFee: number;
  newFee: number;
  relayer: string;
  answer: (yes: boolean) => void;
};

/**
 * Runs one real action on the local chain's pool from a review sheet: proves and sends it, shows the synced private
 * and wallet balances, then records it.
 */
export function useLocalAction() {
  const { localPool, syncLocal, refreshBalance, record } = useSession();
  const [done, setDone] = useState<Done | null>(null);
  const [feeAsk, setFeeAsk] = useState<FeeAsk | null>(null);
  /** `entry` null: the engine's own history shows it (a private send, from the sent history). */
  const run = async (act: (pool: LocalPool) => Promise<Done>, entry: NewActivity | null) => {
    if (!localPool) throw new Error('Open your private balance first.');
    const result = await act(localPool);
    setDone(result);
    await syncLocal();
    refreshBalance();
    if (entry) record(entry);
  };
  /** The relayers to try for one action, as the review drew them; null sends it from the wallet. */
  const relayFor = (relay: Relay): LocalRelay | null => {
    if (relay.relay !== 'network') return null;
    const order =
      relay.order ??
      [relayerOf(relay.chain, relay.relayerId, relay.native)].filter((r) => r !== null);
    // The relayer list can empty while the review is open; sending from the wallet then would skip its consent step.
    if (order.length === 0) throw new Error('No relayer can send this now. Nothing was sent.');
    return {
      order: order.map((r) => ({ address: r.id })),
      confirmFeeIncrease: (increase) =>
        new Promise<boolean>((resolve) => {
          setFeeAsk({
            ...increase,
            answer: (yes) => {
              setFeeAsk(null);
              resolve(yes);
            },
          });
        }),
    };
  };
  return {
    pool: localPool,
    run,
    relayFor,
    feeAsk,
    /** Appended to the done message, so the proving time and the sender are on screen. */
    proofNote:
      done === null
        ? ''
        : ` ${done.proofs > 1 ? `${done.proofs} proofs took ${done.proofSeconds.toFixed(1)} s in all` : `Proof took ${done.proofSeconds.toFixed(1)} s`}.${done.relayer ? ` Sent by relayer ${done.relayer.slice(0, 6)}…${done.relayer.slice(-4)}.` : ''}`,
  };
}

/** The engine names tokens as the app does: 'ETH', a listed symbol or an added token's label. */
export const localToken = (s: string): LocalToken => s;

/** The MOOR address prefix on a chain: the test prefix on the local chain, `moor` on a main network. */
export const moorPrefix = (chain: ChainId) => (chain === 'local' ? 'moort1' : 'moor1');

/** A quick shape check for a MOOR address on `chain`; the engine checks the rest, the chain id included. */
export const moorAddressCheck = (chain: ChainId) => {
  const prefix = moorPrefix(chain);
  return (a: string) => {
    const text = a.trim();
    return text.startsWith(prefix) && /^[02-9ac-hj-np-z]{20,}$/.test(text.slice(prefix.length));
  };
};
