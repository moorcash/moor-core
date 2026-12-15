import { useSession, type Settings } from '../lib/session';
import type { ReviewRow } from '../components/Review';
import {
  AUTO_RELAYER,
  chainOf,
  drawRelayers,
  feePct,
  fmt,
  relayerBand,
  relayerFee,
  relayerOf,
  poolLive,
  type ChainId,
  type RelayerChoice,
  type Symbol,
} from '../lib/market';
import { useRegistry } from '../lib/registry';

/**
 * Who submits one private action, as it applies now; see useRelay. The relayer fee is always in the chain's native
 * coin and comes out of the private native balance, so the fee never shows which token moved.
 */
export type Relay = Pick<Settings, 'relay' | 'relayerId'> & {
  chain: ChainId;
  native: Symbol;
  /**
   * Native coin the relayer takes for the whole action (every transaction); 0 when the wallet sends. With the automatic
   * pick before its draw, the highest fee in the price band, so balance checks hold whichever relayer is drawn.
   */
  fee: number;
  transactions: number;
  /** The setting is "Choose automatically": the relayer is drawn per transaction, weighted by stake. */
  auto: boolean;
  /** Lowest fee per transaction the action may cost; below fee / transactions only for an automatic pick not yet drawn. */
  feeFrom: number;
  /** The drawn order to try relayers in (drawRelay), kept for the whole transaction; null until drawn or when pinned. */
  order: RelayerChoice[] | null;
  /**
   * Set when the saved setting asks for a relayer but none can send this action. It is then blocked: the review offers
   * sending from the wallet as a separate choice (walletChoice), never as a silent switch.
   */
  fallback: 'no-relayer' | 'no-native' | null;
  /** The chain has no MOOR pool yet, so no relayer has quoted a fee and nothing can be sent. */
  noPool?: true;
};

/**
 * The relay setting for the current chain, for an action of `transactions` withdrawals. When no relayer quotes the
 * native coin or the private native balance cannot pay the fee, it is priced as a wallet send with `fallback` set, and
 * the saved setting is left alone; a relayer is used again as soon as both hold.
 */
export function useRelay(transactions = 1): Relay {
  const { chain, settings, privateBalance } = useSession();
  useRegistry();
  const native = chainOf(chain).native;
  const auto = settings.relayerId === AUTO_RELAYER;
  const base = {
    chain,
    native,
    relayerId: settings.relayerId,
    transactions,
    auto,
    feeFrom: 0,
    order: null,
  };
  if (settings.relay === 'self') return { ...base, relay: 'self', fee: 0, fallback: null };
  if (!poolLive(chain)) return { ...base, relay: 'network', fee: 0, fallback: null, noPool: true };
  if (!relayerOf(chain, settings.relayerId, native))
    return { ...base, relay: 'self', fee: 0, fallback: 'no-relayer' };
  const band = auto ? relayerBand(chain, native) : [];
  const highest = band.at(-1)?.fee ?? relayerFee(chain, native, settings.relayerId);
  const fee = highest * transactions;
  if (fee > (privateBalance[native] ?? 0) + 1e-12)
    return { ...base, relay: 'self', fee: 0, fallback: 'no-native' };
  return { ...base, relay: 'network', fee, feeFrom: band[0]?.fee ?? highest, fallback: null };
}

/**
 * Fixes the relayer for one action when the review opens: with the automatic pick, a fresh stake-weighted draw whose
 * first relayer sets the fee shown and charged. The order is kept, so submitting tries the relayer that was shown
 * first (RelayClient.submit(request, order)). An action priced as several transactions is not drawn here, so its
 * review shows the band and checks the balance at its top.
 */
export function drawRelay(relay: Relay): Relay {
  if (relay.relay !== 'network' || !relay.auto || relay.transactions > 1) return relay;
  const order = drawRelayers(relay.chain, relay.native);
  const first = order[0];
  if (!first) return relay;
  return {
    ...relay,
    order,
    relayerId: first.id,
    fee: first.fee * relay.transactions,
    feeFrom: first.fee,
  };
}

const noRelayReason = ({ fallback, native }: Relay) =>
  fallback === 'no-native'
    ? `No ${native} in your private balance for the relayer fee.`
    : fallback === 'no-relayer'
      ? `No relayer takes ${native} fees here.`
      : null;

/** Under the form, when no relayer can send this one: what is wrong and where the way out is. */
export const fallbackNote = (relay: Relay) => {
  const reason = noRelayReason(relay);
  if (!reason) return null;
  return relay.fallback === 'no-native'
    ? `${reason} Add some, or choose to send it from your wallet in the review.`
    : `${reason} You can still send it from your wallet in the review.`;
};

/** What the review's blocked confirm says, and the warning above the separate "Send from my wallet" control. */
export type WalletChoice = { reason: string; warning: string };

/**
 * Set when no relayer can send this action. The review then keeps its confirm blocked with `reason` and sends only
 * when the user presses "Send from my wallet", after reading that their wallet gets linked to the transaction.
 */
export function walletChoice(relay: Relay, walletShort: string): WalletChoice | undefined {
  const reason = noRelayReason(relay);
  if (!reason) return undefined;
  return {
    reason:
      relay.fallback === 'no-native'
        ? `No private ${relay.native} for the relayer fee`
        : `No relayer for ${relay.native} fees`,
    warning: `${reason} Sending it from your wallet links ${walletShort} to this transaction, and anyone can see that link onchain.`,
  };
}

/** Closing clause for private actions: who appears as the sender depends on the relay setting. */
export const senderNote = (relay: Settings['relay']) =>
  relay === 'self'
    ? ' Your wallet sends it, so it is shown as the sender.'
    : ' A relayer sends it, so your wallet is not shown.';

/** Shown in a review when the notes it spends come from more than one deposit (ADR-0034 C3). */
export const mixedSourcesRow = (mixes: boolean | undefined): ReviewRow[] =>
  mixes
    ? [
        {
          label: 'Deposit history',
          value:
            'These funds come from more than one deposit. After this, they can no longer be shown to come from a single deposit in a published set.',
        },
      ]
    : [];

export const relayRow = ({ chain, relay, relayerId, native, auto, fallback }: Relay): ReviewRow =>
  relay === 'self'
    ? {
        label: 'Sent by',
        value: fallback ? 'No relayer can send it' : 'Your wallet (self-relay)',
      }
    : auto && relayerId === AUTO_RELAYER
      ? { label: 'Relayer', value: 'Picked per withdrawal, when sent' }
      : {
          label: auto ? 'Relayer (picked for you)' : 'Relayer',
          value: <span className="mono">{relayerOf(chain, relayerId, native)?.address}</span>,
        };

/**
 * One line for the fees: the MOOR fee comes out of the amount, the relayer fee out of the private native balance.
 * They stay separate words because different parties earn them.
 */
export function feeNote(relay: Relay, { moorRate = 0, pool = false, transactions = 1 } = {}) {
  const taken = [
    ...(moorRate > 0 ? [`a ${feePct(moorRate)} MOOR fee`] : []),
    ...(pool ? ['the pool fee'] : []),
  ];
  const moor = taken.length ? `Includes ${taken.join(' and ')}.` : '';
  if (relay.relay === 'self') return moor || 'No fees.';
  if (relay.noPool)
    return `${moor ? `${moor} ` : ''}Relayer fee: quoted once this chain has a MOOR pool.`;
  const each = relay.fee / transactions;
  // An automatic pick not yet drawn can land anywhere in the price band.
  const undrawn = relay.auto && !relay.order && relay.feeFrom < each;
  const per = undrawn
    ? `${fmt(relay.feeFrom, 6)}–${fmt(each, 6)} ${relay.native}`
    : `${fmt(each, 6)} ${relay.native}`;
  const amount =
    transactions > 1
      ? `${per} per withdrawal${undrawn ? '' : ` (${fmt(relay.fee, 6)} ${relay.native} in all)`}`
      : per;
  const exact = !undrawn
    ? ''
    : transactions > 1
      ? ' Each withdrawal gets its own relayer and fee when it is sent.'
      : ' The exact fee is in the review.';
  return `${moor ? `${moor} ` : ''}Relayer fee: ${amount} from your private ${relay.native}.${exact}`;
}

/** A withdrawal's fee line: the MOOR fee comes out of the amount entered, the relayer fee as everywhere else. */
export function withdrawFeeNote(relay: Relay, rate: number) {
  const moor = `MOOR fee: ${feePct(rate)} of the amount entered.`;
  return relay.relay === 'self' ? moor : `${moor} ${feeNote(relay)}`;
}
