import { useState } from 'react';
import { Shield } from './Shield';

const KEY = 'moor.intro.seen';

/** Shown once on a device: what stays private in MOOR and what does not, before the first action. */
export function Intro() {
  const [show, setShow] = useState(() => {
    try {
      return localStorage.getItem(KEY) !== '1';
    } catch {
      return true;
    }
  });
  if (!show) return null;
  const dismiss = () => {
    try {
      localStorage.setItem(KEY, '1');
    } catch {
      // Storage blocked: the note shows again next visit.
    }
    setShow(false);
  };

  return (
    <aside className="intro" aria-label="How MOOR works">
      <div className="intro__row">
        <Shield kind="private" size={18} />
        <p>
          <b>Private balance.</b> Sends between MOOR addresses don't show who gets paid or how much.
          When a relayer sends for you, they don't show who paid, and swaps don't show who swapped.
        </p>
      </div>
      <div className="intro__row">
        <Shield kind="public" size={18} />
        <p>
          <b>Still public.</b> Moving funds in or out, with the wallet and amount, and each swap's
          pair and amounts. If your own wallet sends a private transaction, it shows as the sender.
        </p>
      </div>
      <div className="intro__acts">
        <button type="button" className="chip chip--ghost" onClick={dismiss}>
          Got it
        </button>
      </div>
    </aside>
  );
}
