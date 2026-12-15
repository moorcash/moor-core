import type { ReactNode } from 'react';
import { decimalsOf, floorTo, fmt, toInput, usdText, type Symbol, type Token } from '../lib/market';
import { TokenSelect } from './TokenSelect';
import { useMask } from '../lib/session';

type Props = {
  label: string;
  token: Symbol;
  onToken: (s: Symbol) => void;
  exclude?: Symbol | undefined;
  amount: string;
  onAmount?: (v: string) => void;
  /** Null while the price is unknown. */
  usdValue: number | null;
  usdNote?: ReactNode;
  balance?: number | undefined;
  /** What the 50% and Max shortcuts may use when part of the balance is held back for a fee; defaults to the balance. */
  spendable?: number | undefined;
  aside?: ReactNode;
  /** The balance is still being read from the chain. */
  loading?: boolean;
  /** Token list and picker note passed to the token picker. */
  tokens?: Token[] | undefined;
  tokenNote?: string | undefined;
};

/** One side of a trade: label, amount, USD value, token pill, and for the paying side the shortcuts and balance. */
export function Well({
  label,
  token,
  onToken,
  exclude,
  amount,
  onAmount,
  usdValue,
  usdNote,
  balance,
  spendable,
  aside,
  loading = false,
  tokens,
  tokenNote,
}: Props) {
  const editable = !!onAmount;
  const mask = useMask();
  const set = (v: string) => onAmount?.(v);
  const usable = Math.min(spendable ?? balance ?? 0, balance ?? 0);

  return (
    <div className="well">
      <div className="well__top">
        <span className="well__label">{label}</span>
        {aside}
      </div>
      <div className="well__main">
        <div className="well__num">
          {editable ? (
            <input
              className="well__input"
              name={`${label.toLowerCase()}-amount`}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              aria-label={`${label} amount`}
              value={amount}
              onChange={(e) => {
                const v = e.target.value.replace(',', '.');
                if (/^\d*\.?\d*$/.test(v)) set(v);
              }}
            />
          ) : (
            <output className="well__input well__input--out" aria-label={`${label} amount`}>
              {amount || '0'}
            </output>
          )}
          <span className="well__usd">
            {usdText(usdValue)}
            {usdNote}
          </span>
        </div>
        <TokenSelect
          value={token}
          onChange={onToken}
          exclude={exclude}
          label={`${label} token`}
          tokens={tokens}
          note={tokenNote}
        />
      </div>
      {editable && balance !== undefined && (
        <div className="well__foot">
          <div className="well__chips">
            <button type="button" className="chip" onClick={() => set('')}>
              Clear
            </button>
            <button
              type="button"
              className="chip"
              disabled={!usable}
              onClick={() =>
                set(
                  toInput(
                    floorTo(Math.min(balance / 2, usable), decimalsOf(token)),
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
              disabled={!usable}
              onClick={() =>
                set(toInput(usable < balance ? floorTo(usable, decimalsOf(token)) : balance, 8))
              }
            >
              Max
            </button>
          </div>
          <span className="well__bal">
            Balance:{' '}
            {loading ? (
              <span className="skel skel--sm" aria-label="Loading" />
            ) : (
              mask(`${fmt(balance)} ${token}`)
            )}
          </span>
        </div>
      )}
    </div>
  );
}
