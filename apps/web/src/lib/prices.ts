import { useEffect, useSyncExternalStore } from 'react';
import { NETWORKS } from './onchain';
import { setPrices, type ListedSymbol, type Symbol } from './market';

/**
 * Live USD prices from the DefiLlama coins API (public, no key). The request carries only token ids, never a wallet address.
 * One id per symbol: native coins by CoinGecko id, tokens by their Ethereum (or Robinhood Chain) contract.
 */
const token = (chain: 'ethereum' | 'robinhood', s: Symbol) =>
  `${chain}:${NETWORKS[chain].tokens[s]?.address}`;

const IDS: Record<ListedSymbol, string> = {
  ETH: 'coingecko:ethereum',
  BNB: 'coingecko:binancecoin',
  USDC: token('ethereum', 'USDC'),
  USDT: token('ethereum', 'USDT'),
  DAI: token('ethereum', 'DAI'),
  WBTC: token('ethereum', 'WBTC'),
  USDG: token('robinhood', 'USDG'),
};

const PRICE_URL = `https://coins.llama.fi/prices/current/${[...new Set(Object.values(IDS))].join(',')}`;
const REFRESH_MS = 30_000;

/** 'unavailable': the feed never answered, so the app shows no dollar values rather than made-up ones. */
export type PriceFeed = { status: 'loading' | 'live' | 'unavailable'; updatedAt: number | null };

let feed: PriceFeed = { status: 'loading', updatedAt: null };
const listeners = new Set<() => void>();

function publish(next: PriceFeed) {
  feed = next;
  listeners.forEach((l) => l());
}

let inflight: Promise<void> | null = null;

/** Fetches once; on failure keeps the last good prices, if any arrived. */
export function refreshPrices() {
  inflight ??= (async () => {
    try {
      const res = await fetch(PRICE_URL, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!res.ok) throw new Error(`Prices ${res.status}`);
      const body = (await res.json()) as { coins: Record<string, { price?: number }> };
      const next: Partial<Record<Symbol, number>> = {};
      for (const [s, id] of Object.entries(IDS)) {
        const p = body.coins[id]?.price;
        if (typeof p === 'number' && p > 0) next[s] = p;
      }
      if (!Object.keys(next).length) throw new Error('No prices in response');
      setPrices(next);
      publish({ status: 'live', updatedAt: Date.now() });
    } catch {
      if (feed.status === 'loading') publish({ status: 'unavailable', updatedAt: null });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

/** Polls while the tab is visible and re-renders the caller on every price update; mount once near the root. */
export function usePriceFeed() {
  useEffect(() => {
    let timer: number | undefined;
    // Bumped on every reschedule so a fetch that resolves after a visibility change cannot start a second timer chain.
    let run = 0;
    const tick = () => {
      window.clearTimeout(timer);
      const mine = ++run;
      if (document.visibilityState !== 'visible') return;
      void refreshPrices().then(() => {
        if (mine === run) timer = window.setTimeout(tick, REFRESH_MS);
      });
    };
    const onVisible = () => {
      window.clearTimeout(timer);
      run++;
      if (document.visibilityState !== 'visible') return;
      if (!feed.updatedAt || Date.now() - feed.updatedAt >= REFRESH_MS) tick();
      else timer = window.setTimeout(tick, REFRESH_MS - (Date.now() - feed.updatedAt));
    };
    tick();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(timer);
      run++;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  return useSyncExternalStore(subscribe, () => feed);
}
