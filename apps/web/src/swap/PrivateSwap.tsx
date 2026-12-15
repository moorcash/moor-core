import { useEffect, useRef, useState } from 'react';
import {
  FEE,
  NO_ROUTE,
  chainOf,
  decimalsOf,
  fmt,
  poolAction,
  stableFor,
  tokenInfo,
  usdOf,
  type Symbol,
} from '../lib/market';
import { usePoolLive } from '../lib/pool';
import { useSession } from '../lib/session';
import { fromUnits, toUnits } from '../lib/units';
import { localToken, moorAddressCheck, moorPrefix, useLocalAction } from '../lib/localAction';
import { Well } from '../components/Well';
import { Review } from '../components/Review';
import { Unavailable } from '../components/Unavailable';
import { QuoteRing } from '../components/QuoteRing';
import { FeeIncrease } from '../components/FeeIncrease';
import { ActionButton, FlipButton, RateLine } from './parts';
import { minOutFor, splitProblem, swapRelayFees } from '../lib/split';
import {
  drawRelay,
  fallbackNote,
  feeNote,
  mixedSourcesRow,
  relayRow,
  senderNote,
  type Relay,
  useRelay,
  walletChoice,
} from './privacy';
import { Fanout, type Recipient } from './PrivatePanel';
import { TokenWarnings } from './TokenWarnings';
import type {
  Done,
  LocalQuote,
  LocalSwapParams,
  LocalSwapPlan,
  SwapStep,
} from '../private/localPool';

/** Base units of the pool tokens; market.ts decimals are display places. */
const UNITS: Partial<Record<Symbol, number>> = { ETH: 18, USDC: 6, DAI: 18, USDG: 6 };
const unitsOf = (s: Symbol) => UNITS[s] ?? tokenInfo(s).custom?.decimals ?? 18;
const short = (a: string) => `${a.trim().slice(0, 9)}…${a.trim().slice(-4)}`;

/** The router's price for what is typed, read again when the pair or amount changes or the ring runs out. */
function useLocalQuote(from: Symbol, to: Symbol, amount: string) {
  const { pool } = useLocalAction();
  const [tick, setTick] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    quote: LocalQuote | null;
    failed: string | null;
  } | null>(null);
  const key = `${from}>${to}:${amount}:${tick}`;
  const value = parseFloat(amount) || 0;
  useEffect(() => {
    if (!pool || !value) return;
    let live = true;
    const timer = window.setTimeout(() => {
      pool
        .quoteSwap(localToken(from), localToken(to), amount)
        .then((quote) => {
          if (live) setResult({ key, quote, failed: null });
        })
        .catch((e: unknown) => {
          const noRoute = e instanceof Error && e.message === NO_ROUTE;
          if (live) setResult({ key, quote: null, failed: noRoute ? NO_ROUTE : 'quote-failed' });
        });
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [pool, from, to, amount, value, key]);
  const current = result?.key === key ? result : null;
  return {
    quote: current?.quote ?? null,
    failed: current?.failed ?? null,
    // No pool, no router: nothing is on its way, so the Buy side stays empty instead of spinning.
    loading: !!pool && value > 0 && !current,
    refresh: () => setTick((t) => t + 1),
  };
}

type Frozen = {
  quote: LocalQuote;
  minOut: bigint;
  plan: LocalSwapPlan;
  recipients: Recipient[];
  relay: Relay;
  params: LocalSwapParams;
};

/**
 * Private Swap against the pool: the quote comes from the router the pool swaps through (on the dev-only local chain,
 * its TEST-ONLY fixed-price router), the proof spends this account's notes, and addresses that do not fit in the
 * proof are paid by follow-up private sends right after it.
 */
export function PrivateSwap() {
  const { localPool } = useSession();
  if (usePoolLive() && !localPool?.canSwap) {
    return (
      <Unavailable
        kind="private"
        title="No private swaps here yet"
        text="This pool has no swap router yet. Send and Withdraw work, and the wallet panel moves funds in."
      />
    );
  }
  return <PrivateSwapForm />;
}

function PrivateSwapForm() {
  const { chain, privateBalance, settings } = useSession();
  const local = useLocalAction();
  const live = usePoolLive();
  const native = chainOf(chain).native;
  const [from, setFrom] = useState<Symbol>(stableFor(chain));
  const [to, setTo] = useState<Symbol>(native);
  const [amount, setAmount] = useState('');
  const [sendOn, setSendOn] = useState(false);
  const [recipients, setRecipients] = useState<Recipient[]>([{ address: '', amount: '' }]);
  const [frozen, setFrozen] = useState<Frozen | null>(null);
  const liveRelay = useRelay();
  const { quote, failed, loading, refresh } = useLocalQuote(from, to, amount);

  const value = parseFloat(amount) || 0;
  const balance = privateBalance[from] ?? 0;
  const clearAmounts = () => setRecipients((list) => list.map((r) => ({ ...r, amount: '' })));
  const pick = (side: 'from' | 'to') => (s: Symbol) => {
    if (side === 'from') {
      if (s === to) {
        setTo(from);
        clearAmounts();
      }
      setFrom(s);
    } else {
      if (s === from) setFrom(to);
      if (s !== to) clearAmounts();
      setTo(s);
    }
  };

  const filled = sendOn ? recipients.filter((r) => r.address.trim() || r.amount) : [];
  const toAddresses = filled.reduce((s, r) => s + toUnits(r.amount, unitsOf(to)), 0n);
  const minOut = quote
    ? minOutFor(quote.amountOut, settings.slippage, toAddresses, filled.length)
    : 0n;
  const floor = fromUnits(minOut, unitsOf(to));
  const sent = fromUnits(toAddresses, unitsOf(to));
  const params: LocalSwapParams = {
    from: localToken(from),
    to: localToken(to),
    amount,
    minOut,
    recipients: filled.map((r) => ({ to: r.address, amount: r.amount })),
  };

  const problem = sendOn
    ? splitProblem(
        filled.map((r) => ({ address: r.address, amount: toUnits(r.amount, unitsOf(to)) })),
        minOut,
        moorAddressCheck(chain),
      )
    : null;
  const addressesOk = problem === null;
  const relayFee = liveRelay.relay === 'network' ? liveRelay.fee : 0;
  let plan: LocalSwapPlan | null = null;
  let planError = '';
  if (
    local.pool &&
    quote &&
    value > 0 &&
    value <= balance &&
    addressesOk &&
    minOut <= quote.amountOut
  ) {
    try {
      plan = local.pool.planSwap(params, relayFee);
    } catch (e) {
      planError = e instanceof Error ? e.message : 'MOOR could not plan this swap.';
    }
  }
  // Every transaction pays its relayer: merges first, the swap, then one follow-up send per three extra addresses.
  const transactions = plan ? plan.merges + 1 + plan.followUpSends : 1;
  const relayFees = swapRelayFees(relayFee, transactions);

  let label = 'Review private swap';
  let disabled = true;
  if (!value) label = 'Enter an amount';
  else if (value > balance) label = 'Insufficient private balance';
  else if (loading) label = 'Getting a quote…';
  else if (failed === NO_ROUTE) label = NO_ROUTE;
  else if (failed)
    label =
      local.pool?.venue === 'test' ? "Couldn't reach the test router" : "Couldn't get a quote";
  else if (!quote) label = 'The fee is more than the amount';
  else if (problem === 'no-address') label = 'Add a MOOR address';
  else if (problem === 'bad-address') label = 'Check the MOOR addresses';
  else if (problem === 'no-amount') label = 'Enter an amount for each address';
  else if (problem === 'over-minimum')
    label = `More than the swap's minimum of ${fmt(floor, decimalsOf(to))} ${to}`;
  else if (problem === 'lone-takes-all')
    label = 'Keep a little of the output yourself, or add another address';
  else if (minOut > quote.amountOut)
    label = `More than the swap returns (${fmt(quote.out, decimalsOf(to))} ${to})`;
  else if (planError) label = planError;
  else if (from === native && value + relayFees > balance + 1e-12)
    label = `Leave ${fmt(relayFees, 6)} ${native} for relayer fees`;
  else if (relayFees > (privateBalance[native] ?? 0) + 1e-12)
    label = `Not enough private ${native} for the relayer fees`;
  else disabled = false;

  const action = poolAction(live, label, disabled);
  const feeLine = feeNote(liveRelay, { moorRate: FEE.privateSwap });
  const fallback = fallbackNote(liveRelay);
  const extraSends = plan?.followUpSends ?? 0;

  const open = () => {
    if (!quote || !plan) return;
    const drawn = drawRelay(liveRelay);
    setFrozen({ quote, minOut, plan, recipients: filled, relay: drawn, params });
  };

  return (
    <>
      <Well
        label="Sell"
        token={from}
        onToken={pick('from')}
        amount={amount}
        onAmount={setAmount}
        usdValue={usdOf(value, from)}
        balance={balance}
        spendable={from === native && relayFee > 0 ? Math.max(balance - relayFee, 0) : balance}
      />
      <FlipButton
        onClick={() => {
          setFrom(to);
          setTo(from);
          setAmount('');
          clearAmounts();
        }}
      />
      <Well
        label="Buy"
        token={to}
        onToken={pick('to')}
        amount={quote ? fmt(quote.out, decimalsOf(to)) : ''}
        usdValue={usdOf(quote?.out ?? 0, to)}
        loading={loading}
        aside={quote && <QuoteRing active={!frozen} onRefresh={refresh} />}
      />

      <Fanout
        on={sendOn}
        onToggle={setSendOn}
        to={to}
        recipients={recipients}
        setRecipients={setRecipients}
        placeholder={`${moorPrefix(chain)}…`}
        isValid={moorAddressCheck(chain)}
        sum={
          quote ? (
            <>
              {fmt(sent, decimalsOf(to))} of at least {fmt(floor, decimalsOf(to))} {to}
            </>
          ) : (
            <>
              {fmt(sent, decimalsOf(to))} {to}
            </>
          )
        }
        note={
          plan &&
          filled.length > 0 &&
          (plan.followUps > 0
            ? `${plan.inProof} paid inside the swap, ${plan.followUps} by ${extraSends === 1 ? 'one private send' : `${extraSends} private sends`} right after it.`
            : plan.inProof === 1
              ? 'Paid inside the swap itself.'
              : `${plan.inProof === 2 ? 'Both' : `All ${plan.inProof}`} paid inside the swap itself.`)
        }
      />

      <TokenWarnings tokens={[from, to]} />
      {live && (
        <div className="note">
          <p>
            Runs now
            {extraSends > 0
              ? `, then ${extraSends === 1 ? 'one private send' : `${extraSends} private sends`}`
              : ', in one transaction'}
            . The pair, the amount in, the router's output, the minimum and the route are public
            {liveRelay.relay === 'self' && !liveRelay.fallback
              ? '. Your wallet sends it, so it shows as the sender.'
              : '; who swapped stays private.'}
          </p>
          {local.pool?.venue === 'test' ? (
            <p>
              Prices here come from the local chain's test router, at a fixed rate. It is not
              Uniswap.
            </p>
          ) : (
            <p>
              Quotes come straight from the contracts on this chain, Uniswap's pools and Pons
              launchpad curves, read through your own RPC, so no price service learns what you are
              about to trade.
              {quote?.route ? ` Route: ${quote.route}.` : ''}
            </p>
          )}
        </div>
      )}
      <ActionButton
        label={action.label}
        disabled={action.disabled}
        primary={!action.disabled}
        onClick={open}
      />
      {!live && value > 0 && <p className="rate__note">{feeLine}</p>}
      {quote && (
        <>
          <RateLine from={from} to={to} amountIn={value} amountOut={quote.out} eta="runs now" />
          <p className="rate__note">{feeLine}</p>
          {fallback && <p className="rate__note">{fallback}</p>}
        </>
      )}

      {frozen && (
        <LocalSwapReview
          frozen={frozen}
          from={from}
          to={to}
          value={value}
          onFinished={() => {
            setAmount('');
            setSendOn(false);
            setRecipients([{ address: '', amount: '' }]);
          }}
          onClose={() => setFrozen(null)}
        />
      )}
    </>
  );
}

type RetryFrom = (progress: (note: string) => void) => Promise<Done>;

function LocalSwapReview({
  frozen,
  from,
  to,
  value,
  onFinished,
  onClose,
}: {
  frozen: Frozen;
  from: Symbol;
  to: Symbol;
  value: number;
  onFinished: () => void;
  onClose: () => void;
}) {
  const { syncLocal, walletShort } = useSession();
  const local = useLocalAction();
  const { quote, minOut, plan, recipients, relay, params } = frozen;
  const [step, setStep] = useState<SwapStep | null>(null);
  // Set once the swap went through but follow-up sends did not: "Try again" then pays only those.
  const retry = useRef<RetryFrom | null>(null);
  const [unpaid, setUnpaid] = useState(0);
  const dTo = decimalsOf(to);
  const floor = fromUnits(minOut, unitsOf(to));
  const sent = recipients.reduce((s, r) => s + (parseFloat(r.amount) || 0), 0);
  const transactions = plan.merges + 1 + plan.followUpSends;
  const fanout = recipients.length > 0;
  const feeLine =
    feeNote(relay, { moorRate: FEE.privateSwap }) +
    (relay.relay === 'network' && transactions > 1
      ? ` ${transactions} transactions, one relayer fee each.`
      : '');

  const swap = (progress: (note: string) => void) =>
    local.run((pool) => pool.swap(params, progress, local.relayFor(relay), setStep), null);
  const confirm = (progress: (note: string) => void) => {
    const again = retry.current;
    if (again)
      return local
        .run(() => again(progress), null)
        .then(() => {
          retry.current = null;
          setUnpaid(0);
        })
        .catch(unpaidFollowUps);
    return swap(progress).catch(unpaidFollowUps);
  };
  // The error class lives in the dev-only engine module, so it is recognised by shape rather than imported.
  const unpaidFollowUps = (e: unknown): never => {
    const left = e as { retry?: RetryFrom; unpaid?: number; pending?: boolean; message?: string };
    if (typeof left.retry === 'function' && typeof left.unpaid === 'number') {
      retry.current = left.retry;
      setUnpaid(left.unpaid);
      void syncLocal();
      const next = left.pending
        ? 'Try again in a minute: MOOR checks the chain first and pays only who is still unpaid.'
        : `Try again to pay ${left.unpaid > 1 ? 'them' : 'it'}; the swap will not run twice, and nobody already paid is paid again.`;
      throw new Error(`${left.message} ${next}`, { cause: e });
    }
    throw e;
  };

  // What the router really paid, less every address, follow-ups included; the record's `kept` counts only the proof.
  const latest = local.pool?.swaps()[0];
  const kept = latest ? Math.max(latest.amountOut - sent, 0) : 0;
  const doneText =
    (latest
      ? fanout
        ? `Swapped ${fmt(latest.entered, decimalsOf(from))} ${from}, paid ${recipients.length} MOOR address${recipients.length > 1 ? 'es' : ''} and kept ${fmt(kept, dTo)} ${to}.`
        : `Swapped ${fmt(latest.entered, decimalsOf(from))} ${from} for ${fmt(kept, dTo)} ${to} in your private balance.`
      : 'Swap done.') + local.proofNote;

  const stepsTotal = transactions;
  const at = !step
    ? 0
    : step.phase === 'merge'
      ? step.index
      : step.phase === 'swap'
        ? plan.merges + 1
        : plan.merges + 1 + step.index;
  const stepNames = [
    ...Array.from(
      { length: plan.merges },
      (_, i) => `Combine notes${plan.merges > 1 ? ` (${i + 1} of ${plan.merges})` : ''}`,
    ),
    'Swap',
    ...Array.from({ length: plan.followUpSends }, (_, i) => {
      const paid = Math.min(3, plan.followUps - 3 * i);
      return `Private send to ${paid} more address${paid > 1 ? 'es' : ''}`;
    }),
  ];

  return (
    <>
      <Review
        title="Review private swap"
        rows={[
          { label: 'You pay', value: `${fmt(value, decimalsOf(from))} ${from}`, strong: true },
          {
            label: fanout ? 'Swap returns' : 'You receive',
            value: `${fmt(quote.out, dTo)} ${to}`,
            strong: true,
          },
          { label: 'Minimum, or nothing swaps', value: `${fmt(floor, dTo)} ${to}` },
          ...(quote.route ? [{ label: 'Route', value: quote.route }] : []),
          ...recipients.map((r, i) => ({
            label: `Address ${i + 1}`,
            value: (
              <>
                <span className="mono">{short(r.address)}</span> {fmt(parseFloat(r.amount), dTo)}{' '}
                {to}
              </>
            ),
          })),
          ...(fanout
            ? [
                {
                  label: 'Stays in your private balance',
                  value: `${fmt(Math.max(quote.out - sent, 0), dTo)} ${to}`,
                },
              ]
            : []),
          ...(plan.followUpSends > 0
            ? [
                {
                  label: 'After the swap',
                  value: `${plan.followUpSends === 1 ? 'One private send pays' : `${plan.followUpSends} private sends pay`} the other ${plan.followUps === 1 ? 'address' : `${plan.followUps} addresses`}`,
                },
              ]
            : []),
          ...(plan.merges > 0
            ? [
                {
                  label: 'Before the swap',
                  value: `Combine ${plan.notes} notes: ${plan.merges} extra transaction${plan.merges > 1 ? 's' : ''}`,
                },
              ]
            : []),
          ...mixedSourcesRow(plan.mixesLabels),
          relayRow(relay),
        ]}
        after={stepsTotal > 1 && <SwapSteps names={stepNames} at={at} />}
        privacy={{
          kind: 'private',
          text:
            (fanout
              ? `Public onchain: the pair, the amount in, what the router returned, the minimum and anything above it. The minimum is what the addresses paid inside the swap and you get together. Which addresses are paid, and each one's share, stay private.${plan.followUpSends > 0 ? ' The private sends after it show as transactions, without who they pay or how much.' : ''}`
              : 'The pair, the amounts and the route are public.' +
                (relay.relay === 'self' ? '' : ' Who swapped stays private.')) +
            senderNote(relay.relay),
        }}
        footnote={feeLine}
        gasUnits={1_100_000 * transactions}
        relayed={relay.relay === 'network'}
        fromWallet={walletChoice(relay, walletShort)}
        confirmLabel={unpaid ? `Pay the ${unpaid} remaining` : 'Confirm private swap'}
        doneText={doneText}
        onConfirm={confirm}
        onFinished={onFinished}
        onClose={onClose}
      />
      {/* A failed relayer hands over to the next; one that charges more asks first. */}
      {local.feeAsk && (
        <FeeIncrease
          native={relay.native}
          previousFee={local.feeAsk.previousFee}
          newFee={local.feeAsk.newFee}
          relayer={local.feeAsk.relayer}
          onContinue={() => local.feeAsk?.answer(true)}
          onCancel={() => local.feeAsk?.answer(false)}
        />
      )}
    </>
  );
}

/** One line per transaction while it runs, so a swap with follow-up sends shows how far it got. */
function SwapSteps({ names, at }: { names: string[]; at: number }) {
  return (
    <ol className="steps" aria-label="Transactions">
      {names.map((name, i) => {
        const state = at === 0 ? 'todo' : i + 1 < at ? 'done' : i + 1 === at ? 'now' : 'todo';
        return (
          <li
            key={i}
            className="steps__item"
            data-state={state}
            aria-current={state === 'now' ? 'step' : undefined}
          >
            <span className="steps__mark" aria-hidden="true">
              {state === 'done' && (
                <svg viewBox="0 0 12 12" width="10" height="10">
                  <path
                    d="m2.5 6.2 2.3 2.3 4.7-5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </span>
            <span>{name}</span>
          </li>
        );
      })}
    </ol>
  );
}
