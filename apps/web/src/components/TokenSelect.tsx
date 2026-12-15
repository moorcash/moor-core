import { useState } from 'react';
import { usePopover } from '../lib/hooks';
import { chainOf, tokenInfo, tokensFor, type Symbol, type Token } from '../lib/market';
import { useSession } from '../lib/session';
import { TokenIcon } from './Logos';

type Props = {
  value: Symbol;
  onChange: (s: Symbol) => void;
  exclude?: Symbol | undefined;
  label: string;
  /** Replaces the chain's usual token list, when a flow offers only some tokens. */
  tokens?: Token[] | undefined;
  /** One line above the list explaining why it differs from the usual one. */
  note?: string | undefined;
};

export function TokenSelect({ value, onChange, exclude, label, tokens, note }: Props) {
  const { open, setOpen, root, trigger, pick } = usePopover();

  const { chain } = useSession();
  const token = tokenInfo(value);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const list = (tokens ?? tokensFor(chain)).filter(
    (t) => !q || t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q),
  );

  return (
    <div className="tsel" ref={root}>
      <button
        type="button"
        className="tsel__btn"
        ref={trigger}
        aria-expanded={open}
        aria-label={`${label}: ${value}`}
        onClick={() => {
          setQuery('');
          setOpen((v) => !v);
        }}
      >
        <TokenIcon symbol={value} size={30} />
        <span className="tsel__text">
          <span className="tsel__sym">{value}</span>
          <span className="tsel__name">{token.name}</span>
        </span>
        <svg className="tsel__caret" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path d="M2 4.5 6 8.5l4-4z" fill="currentColor" />
        </svg>
      </button>
      {open && (
        <div className="tsel__menu">
          <input
            className="tsel__search"
            data-search
            type="search"
            placeholder="Search name or symbol…"
            name="token-search"
            autoComplete="off"
            spellCheck={false}
            aria-label="Search tokens"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {note && !q && <p className="tsel__note">{note}</p>}
          {list.length === 0 && (
            <p className="tsel__none">
              No token matches “{query}” on {chainOf(chain).name}.
            </p>
          )}
          <ul aria-label={label}>
            {list.map((t) => (
              <li key={t.symbol}>
                <button
                  type="button"
                  data-choice
                  aria-current={t.symbol === value}
                  disabled={t.symbol === exclude}
                  onClick={() => {
                    onChange(t.symbol);
                    pick();
                  }}
                >
                  <TokenIcon symbol={t.symbol} size={28} />
                  <span className="tsel__text">
                    <span className="tsel__sym">{t.symbol}</span>
                    <span className="tsel__name">
                      {t.name} · {chainOf(chain).name}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
