import { useEffect, useState } from 'react';
import { tokenInfo, type Symbol } from '../lib/market';
import { useLocalAction } from '../lib/localAction';

/** Below this many deposits and swaps into a token's vault, its private holders are told how small their crowd is. */
const SMALL_CROWD = 25;

const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * What a user should know before moving a token MOOR does not list (ADR-0047): its name proves nothing, and a token
 * few people hold through MOOR hides them in a small crowd. Listed tokens and the native coin show nothing.
 */
export function TokenWarnings({ tokens }: { tokens: Symbol[] }) {
  const unlisted = [...new Set(tokens)].filter((s) => tokenInfo(s).custom);
  if (unlisted.length === 0) return null;
  return (
    <div className="note note--warn" role="note">
      {unlisted.map((s) => (
        <TokenWarning key={s} symbol={s} />
      ))}
    </div>
  );
}

function TokenWarning({ symbol }: { symbol: Symbol }) {
  const { pool } = useLocalAction();
  const token = tokenInfo(symbol).custom!;
  const [crowd, setCrowd] = useState<{ symbol: Symbol; count: number | null } | null>(null);
  useEffect(() => {
    if (!pool) return;
    let live = true;
    pool
      .crowd(symbol)
      .then((count) => live && setCrowd({ symbol, count }))
      .catch(() => live && setCrowd({ symbol, count: null }));
    return () => {
      live = false;
    };
  }, [pool, symbol]);
  const count = crowd?.symbol === symbol ? crowd.count : null;

  return (
    <>
      <p>
        <strong>MOOR doesn't list {symbol}.</strong> Its name, {token.name}, comes from its own
        contract, and anyone can deploy a token called anything. Check the address before you trade:{' '}
        <span className="mono" title={token.address}>
          {shortAddress(token.address)}
        </span>
        . A token's contract can also charge a fee on transfers, block addresses or change balances;
        if it does, only {symbol} held in MOOR is affected.
      </p>
      {count !== null && count < SMALL_CROWD && (
        <p>
          {count === 0
            ? `Nobody has brought ${symbol} into MOOR yet. You would be its only private holder, so whoever watches the chain can tell the next ${symbol} that leaves is yours.`
            : `Only ${count === 1 ? 'one deposit or swap has' : `${count} deposits and swaps have`} brought ${symbol} into MOOR. With so few holders, a deposit and a later withdrawal of ${symbol} are easier to link, so it hides you far less than ETH or USDG.`}
        </p>
      )}
    </>
  );
}
