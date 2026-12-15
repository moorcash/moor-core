import { useEffect, useRef, useState } from 'react';

const PERIOD = 60;

/** Seconds until the quote refreshes, drawn as a draining ring; click to refresh now. */
export function QuoteRing({ onRefresh, active }: { onRefresh: () => void; active: boolean }) {
  const [left, setLeft] = useState(PERIOD);
  const leftRef = useRef(PERIOD);

  useEffect(() => {
    if (!active) return;
    // Count in a ref so onRefresh runs from the timer, not inside a state updater (which React runs during render).
    const id = window.setInterval(() => {
      leftRef.current -= 1;
      if (leftRef.current <= 0) {
        leftRef.current = PERIOD;
        onRefresh();
      }
      setLeft(leftRef.current);
    }, 1000);
    return () => window.clearInterval(id);
  }, [active, onRefresh]);

  const r = 10;
  const c = 2 * Math.PI * r;
  return (
    <button
      type="button"
      className="qring"
      aria-label={`Quote refreshes in ${left} seconds. Refresh now`}
      disabled={!active}
      onClick={() => {
        onRefresh();
        leftRef.current = PERIOD;
        setLeft(PERIOD);
      }}
    >
      <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
        <circle cx="12" cy="12" r={r} className="qring__track" />
        <circle
          cx="12"
          cy="12"
          r={r}
          className="qring__fill"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - left / PERIOD)}
        />
      </svg>
      <span>{active ? left : ''}</span>
    </button>
  );
}
