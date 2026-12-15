import { useEffect, useSyncExternalStore } from 'react';
import {
  CHAINS,
  setLocalRelayers,
  setStakedRelayers,
  type StakedRelayer,
  type Symbol,
} from './market';
import { MULTICALL3, NETWORKS, decodeAggregate3, encodeAggregate3, hexWord, rpc } from './onchain';
import { LOCAL_CHAIN } from './localChain';
import { trimTrailingSlashes } from './text';

/**
 * Relayers staked in RelayerRegistry (moor-core `packages/contracts/src/RelayerRegistry.sol`), one registry on Robinhood
 * Chain for every chain MOOR serves. The app reads who is active and the URL each one registered, then asks each relayer
 * for its fees. Nothing here sends the user's address anywhere: the registry calls and the fee requests are the same
 * for every visitor.
 *
 * Fee document, served by each relayer (there is no MOOR fee API):
 *
 *   GET {url}/fees  ->  {"version":1,"fees":{"<chainId>":{"<tokenAddressLowercase>":"<fee in base units, decimal string>"}}}
 *
 * The fee is fixed per transaction for that token on that chain. The native coin uses
 * 0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee. A relayer whose document is missing, malformed or larger than
 * FEE_DOC_MAX_BYTES is skipped, and so is a token or chain it does not list. Relayers must serve /fees over https with
 * "Access-Control-Allow-Origin: *" (no cookies are sent), or browsers cannot read it.
 */

const isAddress = (v: unknown): v is string =>
  typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v.trim());

/** RelayerRegistry on Robinhood Chain, from VITE_MOOR_REGISTRY; null until it is deployed. */
export const MOOR_REGISTRY: string | null = (() => {
  const v = (import.meta.env as Record<string, unknown> | undefined)?.VITE_MOOR_REGISTRY;
  return isAddress(v) ? v.trim() : null;
})();

/** Selectors checked with `cast sig`. */
const SEL = { relayerCount: '0xcf1a7a21', activeRelayers: '0x9c327b9a', relayerInfo: '6fa192ff' };

const NATIVE_FEE_KEY = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const PAGE_SIZE = 50;
/** The list is append-only and never pruned, so the scan stops somewhere; entries past this are not offered. */
const MAX_SCANNED = 500;
const MAX_URL_LENGTH = 256;
const FEE_TIMEOUT_MS = 4000;
const FEE_DOC_MAX_BYTES = 16_384;
const MAX_FEE_CHAINS = 64;
const MAX_FEE_TOKENS = 64;
/** 2^128 has 39 digits; anything longer is not a fee. */
const MAX_FEE_DIGITS = 39;
const REFRESH_MS = 60_000;

const strip = (hex: string) => hex.replace(/^0x/, '');
const wordAt = (data: string, byte: number) =>
  BigInt(`0x${data.slice(byte * 2, byte * 2 + 64) || '0'}`);
const offsetAt = (data: string, byte: number) => {
  const v = wordAt(data, byte);
  if (v > BigInt(data.length / 2)) throw new Error('Bad ABI offset');
  return Number(v);
};

export function decodeCount(hex: string) {
  return wordAt(strip(hex), 0);
}

/** activeRelayers returns address[]: offset, length, then one address per word. */
export function decodeAddresses(hex: string) {
  const data = strip(hex);
  const start = offsetAt(data, 0);
  const length = offsetAt(data, start);
  if (data.length < (start + 32 + length * 32) * 2) throw new Error('Short address array');
  return Array.from(
    { length },
    (_, i) => `0x${data.slice((start + 32 + i * 32) * 2 + 24, (start + 64 + i * 32) * 2)}`,
  );
}

/** relayerInfo returns the Relayer struct (string url, uint256 staked, uint256 pending, uint64 unlockAt, bool registered). */
export function decodeRelayerInfo(hex: string) {
  const data = strip(hex);
  const tuple = offsetAt(data, 0);
  const urlStart = tuple + offsetAt(data, tuple);
  const length = offsetAt(data, urlStart);
  if (length === 0 || length > MAX_URL_LENGTH) throw new Error('Bad URL length');
  const bytes = data.slice((urlStart + 32) * 2, (urlStart + 32 + length) * 2);
  if (bytes.length !== length * 2) throw new Error('Short URL');
  const codes = bytes.match(/../g)!.map((b) => parseInt(b, 16));
  // The registry only accepts printable ASCII without spaces; anything else means the bytes were not read right.
  if (codes.some((c) => c < 0x21 || c > 0x7e)) throw new Error('Bad URL bytes');
  return {
    url: String.fromCharCode(...codes),
    staked: wordAt(data, tuple + 32),
    pending: wordAt(data, tuple + 64),
    unlockAt: wordAt(data, tuple + 96),
    registered: wordAt(data, tuple + 128) === 1n,
  };
}

export type FeeDoc = Record<string, Record<string, bigint>>;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Strict check of a relayer's fee document; null when anything about it is off. */
export function parseFees(text: string): FeeDoc | null {
  if (text.length > FEE_DOC_MAX_BYTES) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(doc) || doc.version !== 1 || !isPlainObject(doc.fees)) return null;
  const chains = Object.entries(doc.fees);
  if (chains.length > MAX_FEE_CHAINS) return null;
  const out: FeeDoc = {};
  for (const [chainId, tokens] of chains) {
    if (!/^[1-9]\d{0,9}$/.test(chainId) || !isPlainObject(tokens)) return null;
    const entries = Object.entries(tokens);
    if (entries.length > MAX_FEE_TOKENS) return null;
    const fees: Record<string, bigint> = {};
    for (const [token, amount] of entries) {
      if (!/^0x[0-9a-f]{40}$/.test(token)) return null;
      if (
        typeof amount !== 'string' ||
        !new RegExp(`^(0|[1-9]\\d{0,${MAX_FEE_DIGITS - 1}})$`).test(amount)
      )
        return null;
      fees[token] = BigInt(amount);
    }
    out[chainId] = fees;
  }
  return out;
}

/**
 * Only https, no credentials in the URL. `allowHttp` lets plain http through to a loopback host, for the dev-only local
 * relayer; a production build drops that branch.
 */
export function feeUrl(url: string, allowHttp = false) {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const local =
    import.meta.env.DEV &&
    allowHttp &&
    u.protocol === 'http:' &&
    (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  if ((u.protocol !== 'https:' && !local) || u.username || u.password) return null;
  u.search = '';
  u.hash = '';
  u.pathname = `${trimTrailingSlashes(u.pathname)}/fees`;
  return u.toString();
}

/** Reads at most `max` bytes, so a relayer cannot stall the page with a huge reply. */
async function readCapped(res: Response, max: number) {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > max || !res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(all);
}

export async function fetchFees(url: string, allowHttp = false): Promise<FeeDoc | null> {
  const target = feeUrl(url, allowHttp);
  if (!target) return null;
  try {
    const res = await fetch(target, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FEE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const text = await readCapped(res, FEE_DOC_MAX_BYTES);
    return text === null ? null : parseFees(text);
  } catch {
    return null;
  }
}

/** Fees in token units per app chain and symbol, for the chains and tokens the app knows. */
function feesBySymbol(doc: FeeDoc): StakedRelayer['fees'] {
  const out: StakedRelayer['fees'] = {};
  for (const chain of CHAINS) {
    const quoted = doc[String(NETWORKS[chain.id].chainId)];
    if (!quoted) continue;
    const bySymbol: Partial<Record<Symbol, number>> = {};
    const native = quoted[NATIVE_FEE_KEY];
    if (native !== undefined) bySymbol[chain.native] = Number(native) / 1e18;
    for (const [symbol, t] of Object.entries(NETWORKS[chain.id].tokens) as [
      Symbol,
      { address: string; decimals: number },
    ][]) {
      const fee = quoted[t.address.toLowerCase()];
      if (fee !== undefined) bySymbol[symbol] = Number(fee) / 10 ** t.decimals;
    }
    out[chain.id] = bySymbol;
  }
  return out;
}

const call = (url: string, to: string, data: string) =>
  rpc(url, 'eth_call', [{ to, data }, 'latest']);

/** `router()`, checked with `cast sig`. */
const SEL_ROUTER = '0xf887ea40';

/**
 * The relay router the registry deployed (ADR-0043 F3), which serves Robinhood Chain's pools; null without a
 * registry, without a router, or on any other chain.
 */
export async function readRelayRouter(chain: string): Promise<string | null> {
  if (chain !== 'robinhood' || !MOOR_REGISTRY) return null;
  const word = String(await call(NETWORKS.robinhood.rpc, MOOR_REGISTRY, SEL_ROUTER));
  const address = `0x${word.slice(-40)}`;
  return /^0x0{40}$/.test(address) ? null : address;
}

/**
 * Every active relayer with its URL and stake, read from the registry. Throws when the registry cannot be read.
 * `multicall` false reads each relayer with its own call, for a chain without Multicall3 (the local test chain).
 */
export async function readActiveRelayers(registry: string, rpcUrl: string, multicall = true) {
  const count = decodeCount(await call(rpcUrl, registry, SEL.relayerCount));
  const scanned = Number(count < BigInt(MAX_SCANNED) ? count : BigInt(MAX_SCANNED));
  const pages = await Promise.all(
    Array.from({ length: Math.ceil(scanned / PAGE_SIZE) }, (_, i) =>
      call(
        rpcUrl,
        registry,
        SEL.activeRelayers +
          hexWord(i * PAGE_SIZE) +
          hexWord(Math.min(PAGE_SIZE, scanned - i * PAGE_SIZE)),
      ).then(decodeAddresses),
    ),
  );
  const addresses = pages.flat();
  if (addresses.length === 0) return [];
  const infoCalls = addresses.map((a) => ({
    target: registry,
    data: SEL.relayerInfo + hexWord(a),
  }));
  const infos: (string | null)[] = multicall
    ? decodeAggregate3(await call(rpcUrl, MULTICALL3, encodeAggregate3(infoCalls)))
    : await Promise.all(infoCalls.map((c) => call(rpcUrl, c.target, c.data).catch(() => null)));
  return addresses.flatMap((address, i) => {
    const raw = infos[i];
    if (!raw) return [];
    try {
      const info = decodeRelayerInfo(raw);
      return info.registered ? [{ address, url: info.url, staked: info.staked }] : [];
    } catch {
      return [];
    }
  });
}

/** The shared registry's relayers with their fee documents, as the engine takes them; every chain reads these. */
let stakedListings: LocalRelayer[] = [];
export const registryRelayers = () => stakedListings;

/** Active relayers with the fees they publish; one whose fees cannot be read is left out. */
export async function loadStakedRelayers(
  registry: string,
  rpcUrl: string,
  allowHttp = false,
): Promise<StakedRelayer[]> {
  const active = await readActiveRelayers(registry, rpcUrl);
  const docs = await Promise.all(active.map((r) => fetchFees(r.url, allowHttp)));
  stakedListings = active.flatMap((r, i) => {
    const doc = docs[i];
    return doc
      ? [{ address: r.address as `0x${string}`, url: r.url, stake: r.staked, feeByChain: doc }]
      : [];
  });
  return active.flatMap((r, i) => {
    const doc = docs[i];
    if (!doc) return [];
    return [
      {
        ...r,
        short: `${r.address.slice(0, 6)}…${r.address.slice(-4)}`,
        host: new URL(r.url).host,
        fees: feesBySymbol(doc),
      },
    ];
  });
}

/**
 * Dev only: the relayers in the local test chain's own registry (`pnpm dev:chain` runs one), with their fee
 * documents as the engine's RelayClient takes them. Plain http is allowed here because the URLs are on localhost.
 */
export type LocalRelayer = {
  address: `0x${string}`;
  url: string;
  stake: bigint;
  feeByChain: FeeDoc;
};

let localListings: LocalRelayer[] = [];
export const localRelayers = () => localListings;

async function loadLocalRelayers() {
  if (!LOCAL_CHAIN?.registry) return;
  const active = await readActiveRelayers(LOCAL_CHAIN.registry, LOCAL_CHAIN.rpc, false);
  const docs = await Promise.all(active.map((r) => fetchFees(r.url, true)));
  const chainKey = String(LOCAL_CHAIN.chainId);
  localListings = active.flatMap((r, i) => {
    const doc = docs[i];
    if (!doc?.[chainKey]?.[NATIVE_FEE_KEY]) return [];
    return [{ address: r.address as `0x${string}`, url: r.url, stake: r.staked, feeByChain: doc }];
  });
  setLocalRelayers(
    localListings.map((r) => ({
      address: r.address,
      short: `${r.address.slice(0, 6)}…${r.address.slice(-4)}`,
      url: r.url,
      host: new URL(r.url).host,
      staked: r.stake,
      fees: { local: { ETH: Number(r.feeByChain[chainKey]?.[NATIVE_FEE_KEY] ?? 0n) / 1e18 } },
    })),
  );
}

export type RegistryStatus = 'off' | 'loading' | 'ready' | 'failed';

let state: { status: RegistryStatus; relayers: StakedRelayer[] } = {
  status: MOOR_REGISTRY ? 'loading' : 'off',
  relayers: [],
};
let lastAttempt = 0;
let localAttempt = 0;
let inFlight = false;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const publish = (next: typeof state) => {
  state = next;
  listeners.forEach((l) => l());
};

/** Reads the registry again, at most once a minute. A failed refresh keeps the last list it read. */
export async function refreshRegistry() {
  if (
    import.meta.env.DEV &&
    LOCAL_CHAIN?.registry &&
    !(localAttempt && Date.now() - localAttempt < REFRESH_MS)
  ) {
    localAttempt = Date.now();
    // A failed read (the relayer still starting) is tried again on the next call rather than a minute later.
    void loadLocalRelayers().then(
      () => publish({ ...state }),
      () => {
        localAttempt = 0;
      },
    );
  }
  if (!MOOR_REGISTRY || inFlight || (lastAttempt && Date.now() - lastAttempt < REFRESH_MS)) return;
  inFlight = true;
  lastAttempt = Date.now();
  try {
    const relayers = await loadStakedRelayers(MOOR_REGISTRY, NETWORKS.robinhood.rpc);
    setStakedRelayers(relayers);
    publish({ status: 'ready', relayers });
  } catch {
    // Unreadable before any success: no relayer is offered, as when no registry is set.
    if (state.status !== 'ready') publish({ status: 'failed', relayers: [] });
  } finally {
    inFlight = false;
  }
}

/** The registry as last read; the first caller starts the read. */
export function useRegistry() {
  const snapshot = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (!lastAttempt) void refreshRegistry();
  }, []);
  return snapshot;
}
