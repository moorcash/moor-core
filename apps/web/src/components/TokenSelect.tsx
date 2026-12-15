import { useState } from 'react';
import { createPublicClient, http, isAddress } from 'viem';
import { usePopover } from '../lib/hooks';
import { chainOf, tokenInfo, tokensFor, type Symbol, type Token } from '../lib/market';
import { rpcFor } from '../lib/onchain';
import { poolChain } from '../lib/poolChains';
import { useSession } from '../lib/session';
import { addCustomToken, readToken, useCustomTokens, type CustomToken } from '../lib/tokens';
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

  const { chain, settings } = useSession();
  useCustomTokens(chain);
  const token = tokenInfo(value);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  // A pasted address finds the token it belongs to, listed or added, so it is never added twice.
  const listedAt = poolChain(chain)?.tokens.find((t) => t.address.toLowerCase() === q)?.symbol;
  const list = (tokens ?? tokensFor(chain)).filter(
    (t) =>
      !q ||
      t.symbol.toLowerCase().includes(q) ||
      t.name.toLowerCase().includes(q) ||
      t.custom?.address.toLowerCase() === q ||
      t.symbol === listedAt,
  );
  // Any ERC-20 can be added by its address where a pool is live, unless a flow offers a fixed list (ADR-0047).
  const canAdd = !tokens && !!poolChain(chain) && isAddress(query.trim()) && list.length === 0;
  const [found, setFound] = useState<{
    address: string;
    token: CustomToken | null;
    error: string;
  } | null>(null);
  const lookUp = async (address: string) => {
    setFound({ address, token: null, error: '' });
    try {
      const url = await rpcFor(chain, settings.rpc || undefined);
      const client = createPublicClient({ transport: http(url) });
      const read = await readToken(client, address);
      setFound((f) => (f?.address === address ? { address, token: read, error: '' } : f));
    } catch {
      setFound((f) =>
        f?.address === address
          ? {
              address,
              token: null,
              error: 'No ERC-20 token answers at that address on this network.',
            }
          : f,
      );
    }
  };
  const pending = found && found.address === query.trim() ? found : null;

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
            placeholder={
              poolChain(chain) && !tokens
                ? 'Search, or paste a token address…'
                : 'Search name or symbol…'
            }
            name="token-search"
            autoComplete="off"
            spellCheck={false}
            aria-label="Search tokens"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {note && !q && <p className="tsel__note">{note}</p>}
          {list.length === 0 && !canAdd && (
            <p className="tsel__none">
              No token matches “{query}” on {chainOf(chain).name}.
              {poolChain(chain) && !tokens ? ' Paste a token address to add it.' : ''}
            </p>
          )}
          {canAdd && (
            <div className="tsel__add">
              {!pending && (
                <button type="button" className="chip" onClick={() => void lookUp(query.trim())}>
                  Look up this token
                </button>
              )}
              {pending && !pending.token && !pending.error && (
                <p className="tsel__none">Reading the token…</p>
              )}
              {pending?.error && <p className="tsel__none">{pending.error}</p>}
              {pending?.token && (
                <>
                  <p className="tsel__note">
                    <strong>{pending.token.label}</strong> calls itself “{pending.token.name}”. MOOR
                    doesn't list it, and anyone can deploy a token with any name, so check this is
                    the address you meant.
                  </p>
                  <button
                    type="button"
                    className="chip"
                    onClick={() => {
                      const added = addCustomToken(chain, pending.token!);
                      setFound(null);
                      onChange(added.label);
                      pick();
                    }}
                  >
                    Add {pending.token.label}
                  </button>
                </>
              )}
            </div>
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
