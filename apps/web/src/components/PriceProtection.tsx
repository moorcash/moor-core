import { usePopover } from '../lib/hooks';
import { useSession } from '../lib/session';
import { NO_PROTECTION } from '../lib/market';

const STEPS = [0.001, 0.003, 0.005, 0.01, 0.02, 0.03, 0.05, NO_PROTECTION];
const label = (v: number) => (v >= NO_PROTECTION ? 'Off' : `${+(v * 100).toFixed(2)}%`);

/** How far the price may move against a swap before it stops; lives by the tabs, where trades are set up. */
export function PriceProtection() {
  const { settings, setSettings } = useSession();
  const { open, setOpen, root, trigger } = usePopover();
  const index = Math.max(
    0,
    STEPS.findIndex((s) => s >= settings.slippage),
  );
  const fill = `${(index / (STEPS.length - 1)) * 100}%`;

  return (
    <div className="pp" ref={root}>
      <button
        type="button"
        className="pp__btn"
        ref={trigger}
        aria-expanded={open}
        aria-label={`Price protection: ${label(settings.slippage)}`}
        onClick={() => setOpen((v) => !v)}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
          <path
            d="M4 6h7M15 6h1M4 14h1M9 14h7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <circle cx="13" cy="6" r="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <circle cx="7" cy="14" r="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
        <span>{label(settings.slippage)}</span>
      </button>
      {open && (
        <div className="pp__panel" role="dialog" aria-label="Price protection">
          <div className="pp__head">
            <h3>Price protection</h3>
            <b>{settings.slippage >= NO_PROTECTION ? 'No protection' : label(settings.slippage)}</b>
          </div>
          <p>
            How far the price can move against you before the swap stops. Set it too low and the
            swap may not go through.
          </p>
          <input
            className="pp__range"
            type="range"
            min={0}
            max={STEPS.length - 1}
            step={1}
            value={index}
            data-choice
            aria-label="Price protection"
            aria-valuetext={
              settings.slippage >= NO_PROTECTION ? 'No protection' : label(settings.slippage)
            }
            style={{ ['--fill' as string]: fill }}
            onChange={(e) => setSettings({ slippage: STEPS[+e.target.value] ?? NO_PROTECTION })}
          />
          <div className="pp__scale">
            <span>0.1%</span>
            <span>No protection</span>
          </div>
          <div className="pp__chips" role="group" aria-label="Quick picks">
            {[0.001, 0.005, 0.01, 0.03].map((v) => (
              <button
                key={v}
                type="button"
                className="chip chip--xs"
                aria-pressed={settings.slippage === v}
                onClick={() => setSettings({ slippage: v })}
              >
                {label(v)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
