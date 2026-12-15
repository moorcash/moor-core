import { useEffect, useState, type ReactNode } from 'react';
import {
  stableFor,
  floorTo,
  fmt,
  decimalsOf,
  toInput,
  usdOf,
  usdText,
  type Symbol,
  FEE,
  poolAction,
  chainOf,
} from '../lib/market';
import { usePoolLive } from '../lib/pool';
import { useMask, useSession } from '../lib/session';
import { getAddress } from 'viem';
import { EVM_ADDRESS_HINT, evmAddressProblem, shortHex } from '../lib/address';
import { TokenSelect } from '../components/TokenSelect';
import { Review } from '../components/Review';
import { ActionButton } from './parts';
import { Shield } from '../components/Shield';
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
import { localToken, moorAddressCheck, moorPrefix, useLocalAction } from '../lib/localAction';
import { isUserRejection } from '../lib/onchain';
import { FeeIncrease } from '../components/FeeIncrease';
import type { LocalPlan } from '../private/localPool';
import { swapRelayFees } from '../lib/split';

/**
 * Shown until the connected wallet has signed the MOOR key message: the wallet signs it twice, so the
 * engine can check it signs the same way every time, keys are derived in this page and the pool is scanned.
 */
export function PrivateGate({ onConnect }: { onConnect: () => void }) {
  const { connected, openLocal, chain } = useSession();
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (openLocal) void import('../private/localPool').then((m) => setNotice(m.KEY_ROOT_NOTICE));
  }, [openLocal]);
  const sign = () => {
    if (!openLocal) return;
    setSigning(true);
    setError('');
    openLocal()
      .catch((e: unknown) =>
        setError(
          isUserRejection(e)
            ? 'You rejected the signature. Nothing was opened.'
            : e instanceof Error
              ? e.message
              : 'Could not open your private balance.',
        ),
      )
      .finally(() => setSigning(false));
  };
  return (
    <div className="gate">
      <h2 className="gate__title">
        <Shield kind="private" size={24} />
        Open your private balance
      </h2>
      <p className="gate__text">
        {connected
          ? 'Your wallet asks you to sign the MOOR message twice. The second signature checks that it signs the same way every time, so your keys can always be rebuilt. No gas, nothing moves.'
          : `Connect your wallet, then sign to open your private balance on ${chain === 'local' ? 'the local test chain' : chainOf(chain).name}.`}
      </p>
      {notice && (
        <ul className="gate__facts">
          <li>Your wallet shows this notice: “{notice}”</li>
        </ul>
      )}
      <ActionButton
        label={!connected ? 'Connect wallet' : signing ? 'Waiting for signatures…' : 'Sign to open'}
        disabled={signing}
        onClick={connected ? sign : onConnect}
        primary
      />
      {error && (
        <p className="sheet__err" role="alert">
          {error}
        </p>
      )}
      {chain === 'local' && (
        <p className="gate__sim">Local test chain on UNSAFE test keys: real proofs, test money.</p>
      )}
    </div>
  );
}

export type Recipient = { address: string; amount: string };

type FanoutProps = {
  on: boolean;
  onToggle: (on: boolean) => void;
  to: Symbol;
  recipients: Recipient[];
  setRecipients: (update: (list: Recipient[]) => Recipient[]) => void;
  placeholder: string;
  isValid: (address: string) => boolean;
  /** How much of the swap's output the addresses take, under the rows. */
  sum: ReactNode;
  /** Under the sum: what the addresses mean for this swap. */
  note?: ReactNode;
};

/** Option A: the swap's output goes to MOOR addresses, each an exact amount; the rest stays with the sender. */
export function Fanout({
  on,
  onToggle,
  to,
  recipients,
  setRecipients,
  placeholder,
  isValid,
  sum,
  note,
}: FanoutProps) {
  const setRow = (i: number, patch: Partial<Recipient>) =>
    setRecipients((list) => list.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <div className="fanout">
      <label className="toggle">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          onChange={(e) => onToggle(e.target.checked)}
        />
        <span className="toggle__track" aria-hidden="true" />
        <span>Send the output to MOOR addresses</span>
      </label>
      {on && (
        <div className="fanout__body">
          {recipients.map((r, i) => (
            <div key={i} className="fanout__row">
              <input
                className="field"
                name={`fanout-address-${i + 1}`}
                placeholder={placeholder}
                spellCheck={false}
                autoComplete="off"
                aria-label={`MOOR address ${i + 1}`}
                value={r.address}
                aria-invalid={!!r.address.trim() && !isValid(r.address)}
                onChange={(e) => setRow(i, { address: e.target.value })}
              />
              <input
                className="field fanout__amt"
                name={`fanout-amount-${i + 1}`}
                inputMode="decimal"
                placeholder={`0 ${to}`}
                autoComplete="off"
                aria-label={`Amount of ${to} for address ${i + 1}`}
                value={r.amount}
                onChange={(e) => {
                  const v = e.target.value.replace(',', '.');
                  if (/^\d*\.?\d*$/.test(v)) setRow(i, { amount: v });
                }}
              />
              {recipients.length > 1 && (
                <button
                  type="button"
                  className="chip chip--xs fanout__x"
                  aria-label={`Remove address ${i + 1}`}
                  onClick={() => setRecipients((list) => list.filter((_, k) => k !== i))}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                    <path
                      d="M4 4l8 8M12 4l-8 8"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
              )}
            </div>
          ))}
          <div className="fanout__foot">
            <button
              type="button"
              className="chip chip--xs"
              onClick={() => setRecipients((list) => [...list, { address: '', amount: '' }])}
            >
              Add address
            </button>
            <span className="fanout__sum">{sum}</span>
          </div>
          {note && <p className="fanout__note">{note}</p>}
          <p className="field__hint">
            Onchain, only the swap shows. Who gets the {to} and how much stays private.
          </p>
        </div>
      )}
    </div>
  );
}

export function PrivateSend() {
  const { privateBalance, chain, walletShort } = useSession();
  const local = useLocalAction();
  const prefix = moorPrefix(chain);
  const mask = useMask();
  const [token, setToken] = useState<Symbol>(stableFor(chain));
  const liveRelay = useRelay();
  // Drawn when the review opens and kept until it closes, so the fee shown is the fee charged.
  const [drawn, setDrawn] = useState<Relay | null>(null);
  const relay = drawn ?? liveRelay;
  const [amount, setAmount] = useState('');
  const [toMoor, setToMoor] = useState('');
  const [toWallet, setToWallet] = useState('');

  const value = parseFloat(amount) || 0;
  const balance = privateBalance[token] ?? 0;
  // Two separate fields: whichever one is filled decides where the money goes; the other is locked meanwhile.
  const moor = toMoor.trim();
  const typedWallet = toWallet.trim();
  const walletProblem = typedWallet ? evmAddressProblem(typedWallet) : null;
  const walletValid = !!typedWallet && !walletProblem;
  // Checksummed, so the review, the toast and the withdrawal all show the address exactly as it is sent.
  const wallet = walletValid ? getAddress(typedWallet) : typedWallet;
  const kind: 'moor' | 'evm' | null = moor ? 'moor' : wallet ? 'evm' : null;
  const target = kind === 'moor' ? moor : wallet;
  const moorValid = moorAddressCheck(chain)(moor);
  const validTo = kind === 'moor' ? moorValid : kind === 'evm' ? walletValid : false;
  // A send that stays inside MOOR is free; paying a 0x wallet leaves private and is charged as a withdrawal,
  // taken out of the amount sent. The relayer fee comes out of the private native coin instead.
  const feeRate = kind === 'evm' ? FEE.withdraw : 0;
  const fee = value * feeRate;
  const native = relay.native;
  const received = value - fee;
  const relayFee = relay.relay === 'network' ? relay.fee : 0;
  // Planned before the review, with the relay terms: more than two notes means merges first, each with its own
  // relayer fee, and a relayed payment needs a separate private native note for the fee.
  let merge: LocalPlan | null = null;
  let planError = '';
  if (local.pool && value > 0 && value <= balance) {
    try {
      merge =
        kind === 'evm'
          ? local.pool.planWithdraw(localToken(token), amount, relayFee)
          : local.pool.planSend(localToken(token), amount, relayFee);
    } catch (e) {
      planError = e instanceof Error ? e.message : 'MOOR could not plan this send.';
    }
  }
  const transactions = (merge?.merges ?? 0) + 1;
  const relayFees = swapRelayFees(relayFee, transactions);
  // Sending the gas coin itself leaves room for the relayer fee, so Max stays sendable.
  const maxSend =
    token === native && relayFee > 0 ? Math.max(balance - swapRelayFees(relayFee, 1), 0) : balance;
  const feeLine = feeNote(relay, { moorRate: feeRate });
  const fallback = fallbackNote(relay);

  let label = 'Review send';
  let disabled = false;
  if (!value) {
    label = 'Enter an amount';
    disabled = true;
  } else if (value > balance) {
    label = 'Insufficient private balance';
    disabled = true;
  } else if (planError) {
    label = planError;
    disabled = true;
  } else if (token === native && value + relayFees > balance + 1e-12) {
    label = `Leave ${fmt(relayFees, 6)} ${native} for relayer fees`;
    disabled = true;
  } else if (relayFees > (privateBalance[native] ?? 0) + 1e-12) {
    label = `Not enough private ${native} for the relayer fees`;
    disabled = true;
  } else if (!target) {
    label = 'Add a recipient';
    disabled = true;
  } else if (!validTo) {
    label = kind === 'evm' ? 'Check the wallet address' : 'Check the MOOR address';
    disabled = true;
  } else if (received <= 0) {
    label = 'Fees are more than the amount';
    disabled = true;
  }

  const action = poolAction(usePoolLive(), label, disabled);
  const shortTo = kind === 'moor' ? `${moor.slice(0, 9)}…${moor.slice(-4)}` : shortHex(wallet);
  const extra = merge?.merges ?? 0;

  return (
    <>
      <div className="well">
        <div className="well__top">
          <span className="well__label">Send</span>
        </div>
        <div className="well__main">
          <div className="well__num">
            <input
              className="well__input"
              inputMode="decimal"
              placeholder="0"
              name="send-amount"
              autoComplete="off"
              aria-label="Send amount"
              value={amount}
              onChange={(e) => {
                const v = e.target.value.replace(',', '.');
                if (/^\d*\.?\d*$/.test(v)) setAmount(v);
              }}
            />
            <span className="well__usd">{usdText(usdOf(value, token))}</span>
          </div>
          <TokenSelect value={token} onChange={setToken} label="Send token" />
        </div>
        <div className="well__foot">
          <div className="well__chips">
            <button type="button" className="chip" onClick={() => setAmount('')}>
              Clear
            </button>
            <button
              type="button"
              className="chip"
              onClick={() =>
                setAmount(
                  toInput(
                    floorTo(Math.min(balance / 2, maxSend), decimalsOf(token)),
                    decimalsOf(token),
                  ),
                )
              }
            >
              50%
            </button>
            <button
              type="button"
              className="chip"
              onClick={() =>
                setAmount(toInput(floorTo(maxSend, decimalsOf(token)), decimalsOf(token)))
              }
            >
              Max
            </button>
          </div>
          <span className="well__bal">Private balance: {mask(`${fmt(balance)} ${token}`)}</span>
        </div>
      </div>

      <div className="well well--field" data-locked={kind === 'evm'}>
        <div className="well__top">
          <label className="well__label" htmlFor="send-to-moor">
            To MOOR address
          </label>
          <span className="kind kind--moor">
            <Shield kind="private" size={13} />
            Stays private
          </span>
        </div>
        <input
          id="send-to-moor"
          name="send-to-moor"
          className="field"
          placeholder={`${prefix}…`}
          spellCheck={false}
          autoComplete="off"
          value={toMoor}
          disabled={kind === 'evm'}
          onChange={(e) => setToMoor(e.target.value)}
          aria-invalid={!!moor && !moorValid}
          aria-describedby="send-to-moor-hint"
        />
        <span className="field__hint" id="send-to-moor-hint">
          {kind === 'evm' && 'Clear the wallet field to send to a MOOR address instead.'}
          {kind !== 'evm' && !moor && 'Lands in their private balance. Neither side shows onchain.'}
          {moor && !moorValid && `A MOOR address starts with ${prefix} and looks complete.`}
          {moor && moorValid && 'It shows up in their private balance next time they open MOOR.'}
        </span>
      </div>

      <div className="well well--field" data-locked={kind === 'moor'}>
        <div className="well__top">
          <label className="well__label" htmlFor="send-to-wallet">
            To wallet
          </label>
          <span className="kind kind--evm">
            <Shield kind="public" size={13} />
            Arrives publicly
          </span>
        </div>
        <input
          id="send-to-wallet"
          name="send-to-wallet"
          className="field"
          placeholder="0x…"
          spellCheck={false}
          autoComplete="off"
          value={toWallet}
          disabled={kind === 'moor'}
          onChange={(e) => setToWallet(e.target.value)}
          aria-invalid={!!wallet && !walletValid}
          aria-describedby="send-to-wallet-hint"
        />
        <span className="field__hint" id="send-to-wallet-hint">
          {kind === 'moor' && 'Clear the MOOR field to send to a wallet instead.'}
          {kind !== 'moor' && !wallet && 'Lands in an ordinary wallet. Anyone can see it arrive.'}
          {walletProblem && EVM_ADDRESS_HINT[walletProblem]}
          {wallet && walletValid && 'Anyone can see this wallet receive the amount.'}
        </span>
      </div>

      {value > 0 && (
        <dl className="costs costs--inline">
          <div>
            <dt>Recipient gets</dt>
            <dd>
              {fmt(Math.max(received, 0))} {token}
            </dd>
          </div>
          <div>
            <dt>Network gas</dt>
            <dd>
              {relay.noPool
                ? 'Paid by a relayer once this chain has a MOOR pool'
                : relay.relay === 'network'
                  ? 'Paid by the relayer'
                  : 'Estimated in the review'}
            </dd>
          </div>
        </dl>
      )}
      {value > 0 && <p className="rate__note">{feeLine}</p>}
      {value > 0 && fallback && <p className="rate__note">{fallback}</p>}

      <ActionButton
        label={action.label}
        disabled={action.disabled}
        primary={!action.disabled}
        onClick={() => setDrawn(drawRelay(liveRelay))}
      />

      {drawn && (
        <Review
          title={kind === 'evm' ? 'Review send to wallet' : 'Review private send'}
          rows={[
            { label: 'You send', value: `${fmt(value, decimalsOf(token))} ${token}`, strong: true },
            {
              label: 'They receive',
              value: `${fmt(received)} ${token}`,
              strong: true,
            },
            { label: 'To', value: <span className="mono">{shortTo}</span> },
            ...(extra > 0
              ? [
                  {
                    label: 'Before it sends',
                    value: `Combine ${merge?.notes} notes first: ${extra} extra transaction${extra > 1 ? 's' : ''}${relay.relay === 'network' ? `, ${fmt(relay.fee * extra, 6)} ${native} more in relayer fees` : ''}`,
                  },
                ]
              : []),
            ...mixedSourcesRow(merge?.mixesLabels),
            relayRow(relay),
          ]}
          privacy={
            kind === 'evm'
              ? {
                  kind: 'public',
                  text:
                    'The receiving wallet, the token and the amount are public, like any withdrawal from the pool.' +
                    senderNote(relay.relay),
                }
              : {
                  kind: 'private',
                  text:
                    'Amount, token, sender and recipient stay private. Onchain, only the transfer itself is visible.' +
                    senderNote(relay.relay),
                }
          }
          footnote={feeLine}
          gasUnits={450_000}
          relayed={relay.relay === 'network'}
          fromWallet={walletChoice(relay, walletShort)}
          confirmLabel={kind === 'evm' ? 'Send to wallet' : 'Send privately'}
          doneText={
            (kind === 'evm'
              ? `Sent ${fmt(received)} ${token} to ${shortTo}.`
              : `Sent ${fmt(received)} ${token} privately to ${shortTo}.`) + local.proofNote
          }
          onConfirm={(progress) =>
            local.run(
              (pool) =>
                kind === 'evm'
                  ? pool.withdraw(
                      wallet,
                      localToken(token),
                      amount,
                      progress,
                      local.relayFor(relay),
                    )
                  : pool.send(moor, localToken(token), amount, progress, local.relayFor(relay)),
              // A private send shows in History from the engine's sent history; a payout to a wallet is recorded here.
              kind === 'evm'
                ? {
                    scope: 'private',
                    kind: 'Send',
                    title: `To ${shortTo}`,
                    amount: `−${fmt(value)} ${token}`,
                    status: 'Completed',
                  }
                : null,
            )
          }
          onFinished={() => {
            setAmount('');
            setToMoor('');
            setToWallet('');
          }}
          onClose={() => setDrawn(null)}
        />
      )}
      {local.feeAsk && (
        <FeeIncrease
          native={native}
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
