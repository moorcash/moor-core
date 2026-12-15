import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useDialogFocus, useExit } from '../lib/hooks';
import { chainOf, fmt, priceOf, usd } from '../lib/market';
import { useSession } from '../lib/session';
import { gasPrice, isUserRejection } from '../lib/onchain';
import { createPortal } from 'react-dom';
import { Shield } from './Shield';

export type ReviewRow = { label: string; value: ReactNode; strong?: boolean };

type Props = {
  title: string;
  rows: ReviewRow[];
  /** One plain sentence on what an onlooker can see; the shield shows whether the action is private or public. */
  privacy?: { kind: 'public' | 'private'; text: string };
  /** Small print under the button, e.g. which fees the quote already includes. */
  footnote?: string | undefined;
  /** Rough gas units for this kind of transaction, used for the cost estimate. */
  gasUnits?: number;
  /** A pool withdrawal that a relayer can submit; the relayer then pays the gas out of its fee. */
  relayed?: boolean;
  /** Shown under the rows. */
  after?: ReactNode;
  /**
   * Set when no relayer can send it: the confirm stays blocked with `reason`, and only the separate "Send from my
   * wallet" control, under `warning`, sends it from the wallet.
   */
  fromWallet?: { reason: string; warning: string } | undefined;
  confirmLabel: string;
  doneText: ReactNode;
  /** Talks to the wallet: reports each step through `progress`, resolves when sent, throws if it failed or was refused. */
  onConfirm: (progress: (note: string) => void) => Promise<void>;
  /** Runs when the user dismisses the success state; the place to clear the form. */
  onFinished?: () => void;
  onClose: () => void;
};

/** Last look before the wallet signs: amounts, costs, and exactly what becomes public. */
export function Review({
  title,
  rows,
  privacy,
  footnote,
  gasUnits = 200_000,
  relayed,
  after,
  fromWallet,
  confirmLabel,
  doneText,
  onConfirm,
  onFinished,
  onClose,
}: Props) {
  const [step, setStep] = useState<'review' | 'signing' | 'rejected' | 'failed' | 'done'>('review');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [walletChosen, setWalletChosen] = useState(false);
  const blocked = !!fromWallet && !walletChosen;
  const { chain, settings } = useSession();
  // Gas cost in the native coin, or null if the RPC failed; converted to dollars at render so it follows live prices.
  const [gasNative, setGasNative] = useState<number | null | undefined>(undefined);

  // Live gas price from the chain's RPC times typical gas units.
  useEffect(() => {
    let live = true;
    gasPrice(chain, settings.rpc || undefined)
      .then((p) => {
        if (live) setGasNative(p * gasUnits);
      })
      .catch(() => {
        if (live) setGasNative(null);
      });
    return () => {
      live = false;
    };
  }, [chain, settings.rpc, gasUnits]);
  const native = chainOf(chain).native;
  const nativePrice = priceOf(native);
  const gas =
    gasNative === undefined
      ? null
      : gasNative === null
        ? 'Shown in your wallet'
        : nativePrice === null
          ? `≈ ${fmt(gasNative, 6)} ${native}`
          : `≈ ${usd(Math.max(gasNative * nativePrice, 0.01))}`;
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel);
  const close = () => {
    if (step === 'done') onFinished?.();
    onClose();
  };
  const [leaving, leave] = useExit(close);
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && step !== 'signing') closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [step]);

  const sign = () => {
    setStep('signing');
    setNote('Confirm in your wallet…');
    onConfirm(setNote)
      .then(() => setStep('done'))
      .catch((e: unknown) => {
        if (isUserRejection(e)) {
          setStep('rejected');
          return;
        }
        setError(
          e instanceof Error && e.message ? e.message : 'Something went wrong. Nothing was sent.',
        );
        setStep('failed');
      });
  };

  return createPortal(
    <div
      className="sheet"
      role="presentation"
      data-leaving={leaving || undefined}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && step !== 'signing') leave();
      }}
    >
      <div
        className="sheet__panel"
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-step={step}
      >
        {step === 'done' ? (
          <div className="sheet__done" role="status">
            <svg viewBox="0 0 48 48" width="56" height="56" aria-hidden="true">
              <circle cx="24" cy="24" r="21" className="moved__ring" />
              <path d="m15 25 6 6 12-13" className="moved__check" />
            </svg>
            <p>{doneText}</p>
            <button type="button" className="act act--primary" onClick={leave} autoFocus>
              Done
            </button>
          </div>
        ) : (
          <>
            <header className="sheet__head">
              <h2>{title}</h2>
              <button
                type="button"
                className="drawer__close"
                aria-label="Close"
                onClick={leave}
                disabled={step === 'signing'}
              >
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                  <path
                    d="M4 4l8 8M12 4l-8 8"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </header>
            <dl className="sheet__rows">
              {rows.map((r) => (
                <div key={r.label} className={r.strong ? 'is-strong' : undefined}>
                  <dt>{r.label}</dt>
                  <dd>{r.value}</dd>
                </div>
              ))}
              {relayed ? (
                <div>
                  <dt>Network gas</dt>
                  <dd>Paid by the relayer</dd>
                </div>
              ) : (
                <div>
                  <dt>Network gas (est.)</dt>
                  <dd>{gas ?? <span className="skel skel--sm" aria-label="Estimating" />}</dd>
                </div>
              )}
            </dl>
            {after}
            {privacy && (
              <p className={`expo expo--${privacy.kind}`}>
                <Shield kind={privacy.kind} size={18} />
                <span>{privacy.text}</span>
              </p>
            )}
            {blocked && (
              <p className="expo expo--link" role="note">
                <Shield kind="public" size={18} />
                <span>{fromWallet.warning}</span>
              </p>
            )}
            <button
              type="button"
              className={`act${blocked ? '' : ' act--primary'}${step === 'signing' ? ' is-busy' : ''}`}
              onClick={sign}
              disabled={step === 'signing' || blocked}
              autoFocus={!blocked}
            >
              {step === 'signing' && <span className="spin" aria-hidden="true" />}
              {step === 'signing'
                ? note
                : blocked
                  ? fromWallet.reason
                  : step === 'rejected' || step === 'failed'
                    ? 'Try again'
                    : confirmLabel}
            </button>
            {blocked && (
              <button
                type="button"
                className="act act--sm act--quiet"
                onClick={() => {
                  setWalletChosen(true);
                  sign();
                }}
              >
                Send from my wallet
              </button>
            )}
            {step === 'rejected' && (
              <p className="sheet__err" role="alert">
                You rejected the request in your wallet. Nothing was sent.
              </p>
            )}
            {step === 'failed' && (
              <p className="sheet__err" role="alert">
                {error}
              </p>
            )}
            {footnote && <p className="sheet__gas">{footnote}</p>}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
