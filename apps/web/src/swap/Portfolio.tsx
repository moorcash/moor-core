import { useEffect } from 'react';
import {
  CHAINS,
  COMING_SOON,
  TOKENS,
  fmt,
  tokenInfo,
  poolLive,
  usdOf,
  usdText,
  type Balances,
} from '../lib/market';
import { useMask, useSession } from '../lib/session';
import { ChainMark, TokenIcon } from '../components/Logos';
import { Shield } from '../components/Shield';

/**
 * Dollar value of a set of balances; null while any held listed token has no live price. Tokens MOOR does not list
 * never have one (the price feed is never asked about them, ADR-0047), so they are left out of the total.
 */
function value(b: Balances): number | null {
  let sum = 0;
  for (const k of Object.keys(b)) {
    if (!b[k] || tokenInfo(k).custom) continue;
    const v = usdOf(b[k], k);
    if (v === null) return null;
    sum += v;
  }
  return sum;
}

const sumOrNull = (list: (number | null)[]) =>
  list.some((v) => v === null) ? null : list.reduce<number>((s, v) => s + (v ?? 0), 0);

/** Everything the wallet holds across MOOR's six networks, wallet and private balance side by side. */
export function Portfolio({
  onOpenPrivate,
  onConnect,
}: {
  onOpenPrivate: () => void;
  onConnect: () => void;
}) {
  const { connected, unlocked, publicByChain, privateByChain, loadAllChains, allLoading } =
    useSession();
  const mask = useMask();

  // The wallet is read on every network once when the page opens.
  useEffect(() => {
    if (connected) loadAllChains();
  }, [connected]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!connected) {
    return (
      <section className="pf pf--empty">
        <h1>Portfolio</h1>
        <p>Connect your wallet to see what it holds on every network.</p>
        <button type="button" className="act act--accent act--sm" onClick={onConnect}>
          Connect wallet
        </button>
      </section>
    );
  }

  // A network not read yet (or unreachable) shows no figure instead of a zero.
  const pub = CHAINS.map((c) => {
    const b = publicByChain[c.id];
    return { c, v: b ? value(b) : null, read: !!b };
  });
  const privChains = CHAINS.filter((c) => poolLive(c.id));
  const anyPrivate = privChains.length > 0;
  const priv = CHAINS.map((c) => {
    const b = privateByChain[c.id];
    return { c, v: unlocked && b && poolLive(c.id) ? value(b) : 0 };
  });
  const pubTotal = sumOrNull(pub.map((x) => x.v));
  const privTotal = unlocked ? sumOrNull(priv.map((x) => x.v)) : 0;
  const grand = pubTotal === null || privTotal === null ? null : pubTotal + privTotal;
  const tokens = TOKENS.map((t) => {
    const pubAmt = CHAINS.reduce((s, c) => s + (publicByChain[c.id]?.[t.symbol] ?? 0), 0);
    const privAmt = unlocked
      ? privChains.reduce((s, c) => s + (privateByChain[c.id]?.[t.symbol] ?? 0), 0)
      : 0;
    const amt = pubAmt + privAmt;
    return { t, amt, v: usdOf(amt, t.symbol) };
  })
    .filter((x) => x.amt > 0)
    .sort((a, b) => (b.v ?? 0) - (a.v ?? 0));
  const share = (part: number | null) =>
    grand && part !== null ? `${(part / grand) * 100}%` : '0%';

  return (
    <section className="pf" aria-label="Portfolio">
      <header className="pf__head">
        <div>
          <h1>Portfolio</h1>
          <p className="pf__total">
            {allLoading ? (
              <span className="skel skel--lg" aria-label="Loading" />
            ) : (
              mask(usdText(grand))
            )}
          </p>
        </div>
        <button type="button" className="chip" onClick={loadAllChains} disabled={allLoading}>
          {allLoading ? 'Reading…' : 'Refresh'}
        </button>
      </header>

      <div className="pf__split">
        <div className="pf__card">
          <h2>
            <Shield kind="public" size={16} />
            Public wallet
          </h2>
          <p className="pf__num">{mask(usdText(pubTotal))}</p>
          <span className="pf__bar">
            <span style={{ width: share(pubTotal) }} />
          </span>
        </div>
        <div className="pf__card pf__card--private">
          <h2>
            <Shield kind="private" size={16} />
            Private balance
          </h2>
          {!anyPrivate ? (
            <p className="pf__note">{COMING_SOON}</p>
          ) : unlocked ? (
            <>
              <p className="pf__num">{mask(usdText(privTotal))}</p>
              <span className="pf__bar">
                <span style={{ width: share(privTotal) }} />
              </span>
            </>
          ) : (
            <button type="button" className="linkbtn" onClick={onOpenPrivate}>
              Sign to include it
            </button>
          )}
        </div>
      </div>

      <h2 className="pf__sub">By network</h2>
      <ul className="pf__list">
        {pub.map(({ c, v, read }, i) => (
          <li key={c.id}>
            <ChainMark id={c.id} size={28} />
            <span className="pf__name">{c.name}</span>
            <span className="pf__cols">
              <span>
                <small>Public</small>
                {allLoading ? <span className="skel skel--sm" /> : read ? mask(usdText(v)) : '—'}
              </span>
              <span>
                <small>Private</small>
                {!poolLive(c.id) ? '—' : unlocked ? mask(usdText(priv[i]?.v ?? null)) : '—'}
              </span>
            </span>
          </li>
        ))}
      </ul>

      <h2 className="pf__sub">By token</h2>
      {tokens.length === 0 && !allLoading ? (
        <p className="pf__note">No tokens found on these networks.</p>
      ) : (
        <ul className="pf__list">
          {tokens.map(({ t, amt, v }) => (
            <li key={t.symbol}>
              <TokenIcon symbol={t.symbol} size={28} />
              <span className="pf__name">
                {t.symbol}
                <small>{t.name}</small>
              </span>
              <span className="pf__amt">
                <b>{mask(fmt(amt))}</b>
                <small>{mask(usdText(v))}</small>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
