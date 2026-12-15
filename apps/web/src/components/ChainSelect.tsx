import { usePopover } from '../lib/hooks';
import { NETWORK_CHOICES, chainOf } from '../lib/market';
import { useSession } from '../lib/session';
import { ChainMark } from './Logos';

export function ChainSelect() {
  const { chain, setChain } = useSession();
  const { open, setOpen, root, trigger, pick } = usePopover();

  return (
    <div className="csel" ref={root}>
      <button
        type="button"
        className="pill csel__btn"
        ref={trigger}
        aria-expanded={open}
        aria-label={`Network: ${chainOf(chain).name}`}
        onClick={() => setOpen((v) => !v)}
      >
        <ChainMark id={chain} />
        <span className="pill__text">{chainOf(chain).name}</span>
        <svg className="csel__caret" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
          <path d="M2 4.5 6 8.5l4-4z" fill="currentColor" />
        </svg>
      </button>
      {open && (
        <ul className="csel__menu" aria-label="Network">
          <li className="csel__hint">Balances and history are kept per network.</li>
          {NETWORK_CHOICES.map((c, i) => (
            <li key={c.id} style={{ animationDelay: `${i * 0.025}s` }}>
              <button
                type="button"
                data-choice
                aria-current={c.id === chain}
                onClick={() => {
                  pick();
                  void setChain(c.id);
                }}
              >
                <ChainMark id={c.id} size={26} />
                <span>{c.name}</span>
                {c.id === chain && (
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                    <path
                      d="m3.5 8.5 3 3 6-7"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
