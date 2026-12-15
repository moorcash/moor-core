import { useState } from 'react';
import {
  FEE,
  decimalsOf,
  floorTo,
  fmt,
  poolAction,
  stableFor,
  toInput,
  usdOf,
  usdText,
  type Symbol,
} from '../lib/market';
import { usePoolLive } from '../lib/pool';
import { useMask, useSession } from '../lib/session';
import { sanctionsBlock, useSanctions } from '../lib/sanctions';
import { getAddress } from 'viem';
import { EVM_ADDRESS_HINT, evmAddressProblem, shortHex } from '../lib/address';
import { localToken, useLocalAction } from '../lib/localAction';
import { TokenSelect } from '../components/TokenSelect';
import { Review } from '../components/Review';
import { FeeIncrease } from '../components/FeeIncrease';
import { Shield } from '../components/Shield';
import { swapRelayFees } from '../lib/split';
import { ActionButton } from './parts';
import { TokenWarnings } from './TokenWarnings';
import {
  drawRelay,
  fallbackNote,
  mixedSourcesRow,
  relayRow,
  senderNote,
  type Relay,
  useRelay,
  walletChoice,
  withdrawFeeNote,
} from './privacy';

/**
 * Takes a token out of the private balance to any 0x address, the connected wallet included. Public onchain: the
 * destination, the token and the amount show; which private balance paid stays private.
 */
export function PrivateWithdraw() {
  const { privateBalance, chain, walletAddress, walletShort, settings } = useSession();
  const local = useLocalAction();
  const mask = useMask();
  const [token, setToken] = useState<Symbol>(stableFor(chain));
  const [amount, setAmount] = useState('');
  const [to, setTo] = useState('');
  const liveRelay = useRelay();
  // Drawn when the review opens and kept until it closes, so the fee shown is the fee charged.
  const [drawn, setDrawn] = useState<Relay | null>(null);
  const relay = drawn ?? liveRelay;

  const value = parseFloat(amount) || 0;
  const balance = privateBalance[token] ?? 0;
  const typed = to.trim();
  const destProblem = typed ? evmAddressProblem(typed) : null;
  const destValid = !!typed && !destProblem;
  // Checksummed, so the review, the toast and the withdrawal all show the address exactly as it is sent.
  const dest = destValid ? getAddress(typed) : typed;
  const ownWallet = destValid && dest.toLowerCase() === walletAddress.toLowerCase();
  const sanctions = sanctionsBlock(
    useSanctions(chain, destValid ? dest : '', settings.rpc || undefined),
    'destination',
  );
  const native = relay.native;
  const received = value - value * FEE.withdraw;
  const relayFee = relay.relay === 'network' ? relay.fee : 0;
  // Planned with its relay terms: merges before it each pay a relayer fee, and the fee needs a separate native note.
  let merges = 0;
  let mixesLabels = false;
  let planError = '';
  if (local.pool && value > 0 && value <= balance) {
    try {
      ({ merges, mixesLabels } = local.pool.planWithdraw(localToken(token), amount, relayFee));
    } catch (e) {
      planError = e instanceof Error ? e.message : 'MOOR could not plan this withdrawal.';
    }
  }
  const relayFees = swapRelayFees(relayFee, merges + 1);
  // Withdrawing the gas coin itself leaves room for the relayer fee, so Max stays withdrawable.
  const maxOut =
    token === native && relayFee > 0 ? Math.max(balance - swapRelayFees(relayFee, 1), 0) : balance;
  const feeLine = withdrawFeeNote(relay, FEE.withdraw);
  const fallback = fallbackNote(relay);

  let label = 'Review withdrawal';
  let disabled = true;
  if (!value) label = 'Enter an amount';
  else if (value > balance) label = 'Insufficient private balance';
  else if (planError) label = planError;
  else if (token === native && value + relayFees > balance + 1e-12)
    label = `Leave ${fmt(relayFees, 6)} ${native} for relayer fees`;
  else if (relayFees > (privateBalance[native] ?? 0) + 1e-12)
    label = `Not enough private ${native} for the relayer fees`;
  else if (!dest) label = 'Add a destination address';
  else if (!destValid) label = 'Check the destination address';
  else if (sanctions) label = sanctions;
  else if (received <= 0) label = 'Fees are more than the amount';
  else disabled = false;

  const action = poolAction(usePoolLive(), label, disabled);
  const shortTo = destValid ? shortHex(dest) : '';
  const setPart = (part: number) =>
    setAmount(
      toInput(floorTo(Math.min(balance * part, maxOut), decimalsOf(token)), decimalsOf(token)),
    );

  return (
    <>
      <div className="well">
        <div className="well__top">
          <span className="well__label">Withdraw</span>
        </div>
        <div className="well__main">
          <div className="well__num">
            <input
              className="well__input"
              inputMode="decimal"
              placeholder="0"
              name="withdraw-amount"
              autoComplete="off"
              aria-label="Withdraw amount"
              value={amount}
              onChange={(e) => {
                const v = e.target.value.replace(',', '.');
                if (/^\d*\.?\d*$/.test(v)) setAmount(v);
              }}
            />
            <span className="well__usd">{usdText(usdOf(value, token))}</span>
          </div>
          <TokenSelect
            value={token}
            onChange={(s) => {
              setToken(s);
              setAmount('');
            }}
            label="Withdraw token"
          />
        </div>
        <div className="well__foot">
          <div className="well__chips">
            <button type="button" className="chip" onClick={() => setAmount('')}>
              Clear
            </button>
            <button type="button" className="chip" onClick={() => setPart(0.5)}>
              50%
            </button>
            <button type="button" className="chip" onClick={() => setPart(1)}>
              Max
            </button>
          </div>
          <span className="well__bal">Private balance: {mask(`${fmt(balance)} ${token}`)}</span>
        </div>
      </div>

      <div className="well well--field">
        <div className="well__top">
          <label className="well__label" htmlFor="withdraw-to">
            To address
          </label>
          <button
            type="button"
            className="chip chip--xs"
            disabled={!walletAddress || ownWallet}
            onClick={() => setTo(walletAddress)}
          >
            My wallet
          </button>
        </div>
        <input
          id="withdraw-to"
          name="withdraw-to"
          className="field"
          placeholder="0x…"
          spellCheck={false}
          autoComplete="off"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          aria-invalid={!!dest && !destValid}
          aria-describedby="withdraw-to-hint"
        />
        <span className="field__hint" id="withdraw-to-hint">
          {!dest && 'Any 0x wallet. It does not have to be the one you connected.'}
          {destProblem && EVM_ADDRESS_HINT[destProblem]}
          {destValid &&
            (ownWallet ? `Your connected wallet ${walletShort}.` : 'Not your connected wallet.')}
        </span>
      </div>

      {value > 0 && (
        <dl className="costs costs--inline">
          <div>
            <dt>Arrives</dt>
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
      <p className="rate__note">{feeLine}</p>
      {value > 0 && fallback && <p className="rate__note">{fallback}</p>}
      <p className="rate__note">
        <Shield kind="public" size={12} /> A withdrawal is public: the destination address, the
        token and the amount are visible onchain.
      </p>
      <TokenWarnings tokens={[token]} />

      <ActionButton
        label={action.label}
        disabled={action.disabled}
        primary={!action.disabled}
        onClick={() => setDrawn(drawRelay(liveRelay))}
      />

      {drawn && (
        <Review
          title="Review withdrawal"
          rows={[
            {
              label: 'From your private balance',
              value: `${fmt(value, decimalsOf(token))} ${token}`,
              strong: true,
            },
            {
              label: 'Arrives',
              value: `${fmt(received)} ${token}`,
              strong: true,
            },
            {
              label: 'To',
              value: (
                <>
                  <span className="mono">{shortTo}</span>
                  {ownWallet ? ' (your wallet)' : ''}
                </>
              ),
            },
            ...(merges > 0
              ? [
                  {
                    label: 'Before it sends',
                    value: `Combine notes first: ${merges} extra transaction${merges > 1 ? 's' : ''}${relay.relay === 'network' ? `, ${fmt(relay.fee * merges, 6)} ${native} more in relayer fees` : ''}`,
                  },
                ]
              : []),
            ...mixedSourcesRow(mixesLabels),
            relayRow(relay),
          ]}
          privacy={{
            kind: 'public',
            text:
              `The destination address, ${token} and the amount are public. Which private balance paid stays private.` +
              senderNote(relay.relay),
          }}
          footnote={feeLine}
          gasUnits={450_000}
          relayed={relay.relay === 'network'}
          fromWallet={walletChoice(relay, walletShort)}
          confirmLabel="Withdraw"
          doneText={`Withdrew ${fmt(received)} ${token} to ${ownWallet ? 'your wallet' : shortTo}.${local.proofNote}`}
          onConfirm={(progress) =>
            local.run(
              (pool) =>
                pool.withdraw(dest, localToken(token), amount, progress, local.relayFor(relay)),
              {
                scope: 'public',
                kind: 'Withdraw',
                title: `To ${shortTo}`,
                amount: `−${fmt(value)} ${token}`,
                status: 'Completed',
              },
            )
          }
          onFinished={() => {
            setAmount('');
            setTo('');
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
