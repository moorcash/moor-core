import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useDialogFocus, useExit } from '../lib/hooks';
import { fmt, type Symbol } from '../lib/market';

type Props = {
  native: Symbol;
  /** The fee the user accepted for this transaction, per transaction. */
  previousFee: number;
  newFee: number;
  /** Short address of the relayer that would charge the new fee. */
  relayer: string;
  onContinue: () => void;
  onCancel: () => void;
};

/**
 * Asked when the relayer for a transaction fails and the next one in the drawn order charges more (ADR-0029 S2,
 * RelayClient's confirmFeeIncrease). The wallet goes on only after a yes; an equal or lower fee never asks.
 */
export function FeeIncrease({ native, previousFee, newFee, relayer, onContinue, onCancel }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel);
  const [leaving, leave] = useExit(onCancel);
  const cancelRef = useRef(onCancel);
  useEffect(() => {
    cancelRef.current = onCancel;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return createPortal(
    <div
      className="sheet"
      role="presentation"
      data-leaving={leaving || undefined}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) leave();
      }}
    >
      <div
        className="sheet__panel"
        ref={panel}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="fee-up-title"
        aria-describedby="fee-up-text"
      >
        <header className="sheet__head">
          <h2 id="fee-up-title">The next relayer costs more</h2>
        </header>
        <p className="sheet__lead" id="fee-up-text">
          The relayer for this transaction didn't get it through. The next one in line charges a
          higher fee.
        </p>
        <dl className="sheet__rows">
          <div>
            <dt>Fee you accepted</dt>
            <dd>
              {fmt(previousFee, 6)} {native}
            </dd>
          </div>
          <div className="is-strong">
            <dt>New fee</dt>
            <dd>
              {fmt(newFee, 6)} {native}
            </dd>
          </div>
          <div>
            <dt>Relayer</dt>
            <dd className="mono">{relayer}</dd>
          </div>
        </dl>
        <button type="button" className="act act--primary" onClick={onContinue}>
          Pay {fmt(newFee, 6)} {native} and continue
        </button>
        <button type="button" className="act act--quiet" onClick={leave} autoFocus>
          Stop here
        </button>
        <p className="sheet__gas">
          If you stop, no other relayer is tried. The fee comes from your private {native}.
        </p>
      </div>
    </div>,
    document.body,
  );
}
