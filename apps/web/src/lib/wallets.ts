import { useSyncExternalStore } from 'react';
import type { Eip1193 } from './onchain';

export type WalletId =
  'metamask' | 'rabby' | 'coinbase' | 'phantom' | 'okx' | 'binance' | 'brave' | 'trust';

type Wallet = {
  id: WalletId;
  name: string;
  /** Official download page, for the Install link when the wallet is not in this browser. */
  site: string;
  /** EIP-6963 reverse-DNS ids the wallet announces itself with. */
  rdns: readonly string[];
};

export const WALLETS: readonly Wallet[] = [
  {
    id: 'metamask',
    name: 'MetaMask',
    site: 'https://metamask.io/download/',
    rdns: ['io.metamask'],
  },
  { id: 'rabby', name: 'Rabby', site: 'https://rabby.io/', rdns: ['io.rabby'] },
  {
    id: 'coinbase',
    name: 'Coinbase Wallet',
    site: 'https://www.coinbase.com/wallet',
    rdns: ['com.coinbase.wallet'],
  },
  { id: 'phantom', name: 'Phantom', site: 'https://phantom.com/download', rdns: ['app.phantom'] },
  {
    id: 'okx',
    name: 'OKX Wallet',
    site: 'https://web3.okx.com/download',
    rdns: ['com.okex.wallet'],
  },
  {
    id: 'binance',
    name: 'Binance Wallet',
    site: 'https://www.binance.com/en/web3wallet',
    rdns: ['com.binance.wallet'],
  },
  {
    id: 'brave',
    name: 'Brave Wallet',
    site: 'https://brave.com/wallet/',
    rdns: ['com.brave.wallet'],
  },
  {
    id: 'trust',
    name: 'Trust Wallet',
    site: 'https://trustwallet.com/download',
    rdns: ['com.trustwallet.app'],
  },
];

/** What a wallet sends with an EIP-6963 announcement. */
export type Announced = {
  info: { uuid: string; name: string; icon: string; rdns: string };
  provider: Eip1193;
};

export type WalletStatus = 'connected' | 'ready' | 'install';

export type WalletRow = {
  key: string;
  /** Null for a wallet outside the supported list that still announced itself. */
  id: WalletId | null;
  name: string;
  /** Only set for a supported wallet; an unknown one has no trusted download page. */
  site: string | null;
  /** The wallet's own icon as a data: image, when it announced one. */
  icon: string | null;
  provider: Eip1193 | null;
  status: WalletStatus;
};

type Flags = Record<string, unknown>;

/**
 * Names the wallet behind a lone window.ethereum. Many wallets also set isMetaMask for compatibility,
 * so their own flag is checked first and MetaMask only matches when nothing else does.
 */
export function legacyWallet(p: Eip1193): WalletId | null {
  const f = p as unknown as Flags;
  if (f.isRabby) return 'rabby';
  if (f.isBraveWallet) return 'brave';
  if (f.isPhantom) return 'phantom';
  if (f.isOkxWallet || f.isOKExWallet) return 'okx';
  if (f.isTrust || f.isTrustWallet) return 'trust';
  if (f.isCoinbaseWallet) return 'coinbase';
  if (f.isBinance) return 'binance';
  if (f.isMetaMask) return 'metamask';
  return null;
}

const ICON = /^data:image\/(?:png|svg\+xml|webp|jpeg|gif)[;,]/;
const MAX_ICON = 100_000;

/** EIP-6963 requires a data URI; anything else (a remote URL, a script scheme) is dropped. */
export function safeIcon(icon: unknown): string | null {
  return typeof icon === 'string' && icon.length <= MAX_ICON && ICON.test(icon) ? icon : null;
}

/** A display name from an announcement: trimmed, capped, never empty. */
export function cleanName(name: unknown): string {
  const text = typeof name === 'string' ? name.trim().slice(0, 32).trim() : '';
  return text || 'Browser wallet';
}

const RANK: Record<WalletStatus, number> = { connected: 0, ready: 1, install: 2 };

/**
 * The rows of the wallet list: every supported wallet, found through EIP-6963 or the window.ethereum fallback,
 * plus any other wallet that announced itself. Connected first, then wallets in this browser, then the rest.
 */
export function walletRows(
  announced: readonly Announced[],
  legacy: Eip1193 | null | undefined,
  connected: Eip1193 | null,
): WalletRow[] {
  const statusOf = (p: Eip1193 | null): WalletStatus =>
    !p ? 'install' : p === connected ? 'connected' : 'ready';
  const claimed = new Set<Eip1193>();
  const rows: WalletRow[] = [];

  for (const w of WALLETS) {
    const hit = announced.find((a) => w.rdns.includes(a.info.rdns));
    const provider = hit?.provider ?? null;
    if (provider) claimed.add(provider);
    rows.push({
      key: w.id,
      id: w.id,
      name: w.name,
      site: w.site,
      icon: safeIcon(hit?.info.icon),
      provider,
      status: statusOf(provider),
    });
  }

  for (const a of announced) {
    if (claimed.has(a.provider)) continue;
    claimed.add(a.provider);
    rows.push({
      key: `6963:${a.info.uuid}`,
      id: null,
      name: cleanName(a.info.name),
      site: null,
      icon: safeIcon(a.info.icon),
      provider: a.provider,
      status: statusOf(a.provider),
    });
  }

  // A wallet that only injects window.ethereum fills its own row, or gets a plain one if it is not on the list.
  if (legacy && !claimed.has(legacy)) {
    const id = legacyWallet(legacy);
    const row = id ? rows.find((r) => r.id === id && !r.provider) : undefined;
    if (row) {
      row.provider = legacy;
      row.status = statusOf(legacy);
    } else if (!id || !rows.some((r) => r.id === id)) {
      rows.push({
        key: 'injected',
        id: null,
        name: 'Browser wallet',
        site: null,
        icon: null,
        provider: legacy,
        status: statusOf(legacy),
      });
    }
  }

  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => RANK[a.r.status] - RANK[b.r.status] || a.i - b.i)
    .map(({ r }) => r);
}

// EIP-6963 announcements, kept for the whole visit so the list is ready the next time it opens.
const found = new Map<string, Announced>();
let snapshot: Announced[] = [];
const listeners = new Set<() => void>();

function onAnnounce(e: Event) {
  const detail = (e as CustomEvent<Partial<Announced>>).detail;
  const uuid = detail?.info?.uuid;
  if (typeof uuid !== 'string' || typeof detail?.provider?.request !== 'function') return;
  found.set(uuid, detail as Announced);
  snapshot = [...found.values()];
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener('eip6963:announceProvider', onAnnounce);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('eip6963:announceProvider', onAnnounce);
  };
}

const getSnapshot = () => snapshot;
const NONE: Announced[] = [];

/** Wallets that announced themselves through EIP-6963 since the list first opened. */
export function useAnnouncedWallets() {
  return useSyncExternalStore(subscribe, getSnapshot, () => NONE);
}
