import { decimalsOf, fmt, type Symbol } from '../lib/market';

export function FlipButton({ onClick }: { onClick: () => void }) {
  return (
    <div className="flip">
      <button type="button" className="flip__btn" aria-label="Switch tokens" onClick={onClick}>
        <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
          <path
            d="M7 3.5v12M7 15.5l-3-3M7 15.5l3-3M13 16.5v-12M13 4.5l-3 3M13 4.5l3 3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    </div>
  );
}

export function ActionButton({
  label,
  disabled,
  onClick,
  primary,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  primary?: boolean;
}) {
  return (
    // Every box falls back to "Connect wallet" before anything else; that one step gets the brand colour.
    <button
      type="button"
      className={`act ${label === 'Connect wallet' ? 'act--accent' : primary ? 'act--primary' : ''}`}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

/** What one unit of the input actually buys: output over input, so every fee on the way is already in it. */
export function RateLine({
  from,
  to,
  amountIn,
  amountOut,
  eta,
}: {
  from: Symbol;
  to: Symbol;
  amountIn: number;
  amountOut: number;
  eta?: string;
}) {
  const rate = amountOut / amountIn;
  // Small rates (1 USDC = 0.000663 ETH) need extra places to keep about five significant figures.
  const places =
    rate > 0 && rate < 1
      ? Math.max(decimalsOf(to), 4 - Math.floor(Math.log10(rate)))
      : decimalsOf(to);
  return (
    <div className="rate">
      <span>
        1 {from} = {fmt(rate, places)} {to} after fees
      </span>
      {eta && (
        <span className="rate__eta">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <circle cx="8" cy="8" r="7" fill="currentColor" />
            <path
              d="M8 4.5V8l2.5 1.5"
              stroke="var(--bg)"
              strokeWidth="1.5"
              fill="none"
              strokeLinecap="round"
            />
          </svg>
          {eta}
        </span>
      )}
    </div>
  );
}
