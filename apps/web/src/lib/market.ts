import { LOCAL_CHAIN } from './localChain';
import { isBypassing } from './bypass';
import { poolChain } from './poolChains';
import { customToken, customTokens, type CustomToken } from './tokens';

/** Chains, tokens, live prices and MOOR's fees. Every figure here is either fixed by MOOR or read live. */

/** The tokens MOOR lists, with names it checked. */
export type ListedSymbol = 'ETH' | 'BNB' | 'USDC' | 'USDT' | 'DAI' | 'WBTC' | 'USDG';

/**
 * A token's key in the app: a listed symbol, or the label of a token added by address or found in the pool
 * ("AAPL·aF3D", tokens.ts), which no listed symbol can equal.
 */
export type Symbol = string;

export type Token = {
  symbol: Symbol;
  name: string;
  decimals: number;
  /** Set for a token MOOR does not list: anyone can deploy a contract with any name (ADR-0047). */
  custom?: CustomToken;
};

/** `decimals` here are display places, not the token's base units. */
export const TOKENS: Token[] = [
  { symbol: 'ETH', name: 'Ether', decimals: 6 },
  { symbol: 'BNB', name: 'BNB', decimals: 5 },
  { symbol: 'USDC', name: 'USD Coin', decimals: 2 },
  { symbol: 'USDT', name: 'Tether USD', decimals: 2 },
  { symbol: 'DAI', name: 'Dai', decimals: 2 },
  { symbol: 'WBTC', name: 'Wrapped Bitcoin', decimals: 8 },
  { symbol: 'USDG', name: 'Global Dollar', decimals: 2 },
];

const customInfo = (t: CustomToken): Token => ({
  symbol: t.label,
  name: t.name,
  decimals: Math.min(6, t.decimals),
  custom: t,
});

export const tokenInfo = (s: Symbol): Token => {
  const listed = TOKENS.find((t) => t.symbol === s);
  if (listed) return listed;
  const custom = customToken(s);
  return custom ? customInfo(custom) : { symbol: s, name: s, decimals: 6 };
};

export const isListed = (s: Symbol) => TOKENS.some((t) => t.symbol === s);

export type ChainId = 'base' | 'robinhood' | 'ethereum' | 'arbitrum' | 'optimism' | 'bnb' | 'local';

export type Chain = { id: ChainId; name: string; short: string; native: Symbol; color: string };

/**
 * MOOR's six chains (ADR-0031), each its own pool and its own anonymity set; the native coin pays gas there.
 * Robinhood Chain comes first because MOOR launches there (ADR-0032 R2, ADR-0042). Naming a chain here is not a claim that MOOR runs on it.
 */
export const CHAINS: Chain[] = [
  { id: 'robinhood', name: 'Robinhood Chain', short: 'RH', native: 'ETH', color: '#2a2f2c' },
  { id: 'base', name: 'Base', short: 'BASE', native: 'ETH', color: '#0052ff' },
  { id: 'ethereum', name: 'Ethereum', short: 'ETH', native: 'ETH', color: '#627eea' },
  { id: 'arbitrum', name: 'Arbitrum', short: 'ARB', native: 'ETH', color: '#28a0f0' },
  { id: 'optimism', name: 'Optimism', short: 'OP', native: 'ETH', color: '#ff0420' },
  { id: 'bnb', name: 'BNB Chain', short: 'BNB', native: 'BNB', color: '#f0b90b' },
];

/** Dev only (localChain.ts): a local chain with a real pool. Kept out of CHAINS, so portfolio totals and registries skip it. */
const LOCAL: Chain = {
  id: 'local',
  name: 'Local test chain',
  short: 'LOCAL',
  native: 'ETH',
  color: '#7d8580',
};

/** The networks the picker offers. */
export const NETWORK_CHOICES: Chain[] = LOCAL_CHAIN ? [...CHAINS, LOCAL] : CHAINS;

export const chainOf = (id: ChainId): Chain =>
  id === 'local' ? LOCAL : CHAINS.find((c) => c.id === id)!;

/**
 * Whether a MOOR pool is deployed on a chain, so its final actions (move in, swap, send, withdraw) can go through: the
 * dev-only local test chain, and Robinhood Chain once its pool is configured (poolChains.ts). Every chain still shows
 * the full Private screens; where this is false their primary button reads COMING_SOON and stays disabled.
 */
export const poolLive = (id: ChainId, live: (id: ChainId) => boolean = (c) => !!poolChain(c)) =>
  live(id);

/** The primary button's label on a chain with no pool. */
export const COMING_SOON = 'Coming soon';

/** A primary button's label and state: the caller's own on a live chain, otherwise disabled as COMING_SOON. */
export const poolAction = (live: boolean, label: string, disabled = false) =>
  live ? { label, disabled } : { label: COMING_SOON, disabled: true };

/** The network the app opens on: the local test chain while a developer runs one, otherwise the first chain. */
export const startChain = (local = LOCAL_CHAIN): ChainId => (local ? 'local' : CHAINS[0]!.id);

/**
 * Pool assets per chain: native USDC only (no USDC.e), no cDAI (team, 2026-12-09: new cDAI is paused). Robinhood Chain: ETH and Paxos USDG, the only
 * stablecoin Robinhood's docs list (team, 2026-12-09).
 */
const POOL_ASSETS: Record<ChainId, ListedSymbol[]> = {
  ethereum: ['ETH', 'USDC', 'USDT', 'DAI', 'WBTC'],
  arbitrum: ['ETH', 'USDC', 'USDT', 'DAI', 'WBTC'],
  base: ['ETH', 'USDC', 'USDT', 'DAI'],
  optimism: ['ETH', 'USDC', 'USDT', 'DAI', 'WBTC'],
  robinhood: ['ETH', 'USDG'],
  bnb: ['BNB', 'USDC', 'USDT', 'DAI'],
  local: LOCAL_CHAIN?.dai ? ['ETH', 'USDC', 'DAI'] : ['ETH', 'USDC'],
};

/** The chain's listed tokens, then the ones added by address or found in its pool, where a pool is live. */
export const tokensFor = (id: ChainId): Token[] => [
  ...POOL_ASSETS[id].map(tokenInfo),
  ...(poolChain(id) ? customTokens(id).map(customInfo) : []),
];

/** The dollar stablecoin a chain's screens start on: USDC where it exists, otherwise USDG. */
export const stableFor = (id: ChainId): Symbol =>
  POOL_ASSETS[id].includes('USDC') ? 'USDC' : 'USDG';

/** Current USD prices from the live feed (prices.ts); a symbol is missing until the feed has priced it. */
export const PRICE: Partial<Record<Symbol, number>> = {};

export const setPrices = (next: Partial<Record<Symbol, number>>) => {
  Object.assign(PRICE, next);
};

export const priceOf = (s: Symbol): number | null => PRICE[s] ?? null;

/** Dollar value of an amount, or null while its price is unknown. */
export const usdOf = (amount: number, s: Symbol): number | null => {
  const p = priceOf(s);
  return p === null ? null : amount * p;
};

export type Balances = Record<Symbol, number>;

export const ZERO_BALANCES: Balances = {
  ETH: 0,
  BNB: 0,
  USDC: 0,
  USDT: 0,
  DAI: 0,
  WBTC: 0,
  USDG: 0,
};

/**
 * MOOR fees, set by the team (2026-12-09): swap 0.20%; leaving private for any 0x wallet, the user's own included,
 * 0.10%; moving in and sending to a MOOR address are free.
 */
export const FEE = { privateSwap: 0.002, withdraw: 0.001 };

/** A swap quote's error when no Uniswap pool connects the pair, directly or through WETH (route.ts). */
export const NO_ROUTE = 'No Uniswap pool trades this pair';

/** Price protection of 1 (100%) means no protection: the swap fills at any price. */
export const NO_PROTECTION = 1;

/** Below this much of the native coin in the private balance, a deposit of another token suggests adding some. */
export const NATIVE_NUDGE_USD = 5;

/**
 * Relayers are paid in the native coin from the private balance, so a deposit of only tokens would leave every
 * private action sent from the wallet. Returns how much native coin to suggest moving in too, or null when no nudge
 * applies: the wallet sends anyway, the deposit is the native coin, the private side already holds enough, the
 * wallet has none, or the price is unknown.
 */
export function nativeNudge({
  depositing,
  native,
  relay,
  privateNative,
  walletNative,
  price,
}: {
  depositing: Symbol;
  native: Symbol;
  relay: 'network' | 'self';
  privateNative: number;
  walletNative: number;
  price: number | null;
}): number | null {
  if (relay === 'self' || depositing === native || !price || walletNative <= 0) return null;
  if (privateNative * price >= NATIVE_NUDGE_USD) return null;
  return Math.min(NATIVE_NUDGE_USD / price, walletNative);
}

/** A fee rate as shown everywhere in the app, e.g. 0.001 as "0.10%". */
export const feePct = (rate: number) => `${(rate * 100).toFixed(2)}%`;

/** settings.relayerId for the stake-weighted random pick within the price band (ADR-0029). */
export const AUTO_RELAYER = 'auto';

/** A relayer staked in a MOOR registry, with the fixed fee it publishes per chain and token, in token units. */
export type StakedRelayer = {
  address: string;
  short: string;
  url: string;
  host: string;
  staked: bigint;
  fees: Partial<Record<ChainId, Partial<Record<Symbol, number>>>>;
};

// Set by registry.ts once it reads the registry; empty until then and when no registry is configured.
let staked: StakedRelayer[] = [];
export const setStakedRelayers = (list: StakedRelayer[]) => {
  staked = list;
};

// Dev only: the local test chain's own registry (registry.ts); empty when no local relayer runs.
let localStaked: StakedRelayer[] = [];
export const setLocalRelayers = (list: StakedRelayer[]) => {
  localStaked = list;
};

/** A relayer as offered for one token on one chain. `id` is what settings.relayerId stores. */
export type RelayerChoice = {
  id: string;
  address: string;
  host: string;
  fee: number;
  stake: bigint;
};

/** Relayers that can submit `s` on `chain`, cheapest first. */
export function relayerChoices(chain: ChainId, s: Symbol): RelayerChoice[] {
  const list = chain === 'local' ? localStaked : staked;
  return list
    .filter((r) => !isBypassing(r.address))
    .flatMap((r) => {
      const fee = r.fees[chain]?.[s];
      return fee === undefined
        ? []
        : [{ id: r.address.toLowerCase(), address: r.short, host: r.host, fee, stake: r.staked }];
    })
    .sort((a, b) => a.fee - b.fee);
}

/** The saved relayer if it can submit `s`, else the first choice (the cheapest); null when none can. */
export const relayerOf = (chain: ChainId, id: string, s: Symbol): RelayerChoice | null => {
  const list = relayerChoices(chain, s);
  return list.find((r) => r.id === id.toLowerCase()) ?? list[0] ?? null;
};

export const relayerFee = (chain: ChainId, s: Symbol, relayerId: string) =>
  relayerOf(chain, relayerId, s)?.fee ?? 0;

/** A token-unit fee in whole 1e-12 units, so the band bound compares integers: in floats 0.0003 * 1.2 < 0.00036. */
const picoUnits = (fee: number) => Math.round(fee * 1e12);

/** Relayers quoting at most 1.2 times the cheapest fee, bound included, cheapest first (ADR-0028). */
export function relayerBand(chain: ChainId, s: Symbol): RelayerChoice[] {
  const list = relayerChoices(chain, s);
  const cheapest = list[0];
  if (!cheapest) return [];
  const ceiling = picoUnits(cheapest.fee) * 12;
  return list.filter((r) => picoUnits(r.fee) * 10 <= ceiling);
}

/** A uniform bigint in [0, bound): crypto random bits, redrawn while at or above the bound. */
function randomBelow(bound: bigint): bigint {
  const bits = (bound - 1n).toString(2).length;
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  for (;;) {
    crypto.getRandomValues(bytes);
    bytes[0] = (bytes[0] ?? 0) & (0xff >> (bytes.length * 8 - bits));
    const value = bytes.reduce((v, b) => (v << 8n) | BigInt(b), 0n);
    if (value < bound) return value;
  }
}

/** The relayer whose share of the stake total holds `point`. */
function indexByStake(band: RelayerChoice[], point: bigint): number {
  let left = point;
  return band.findIndex((r) => {
    if (left < r.stake) return true;
    left -= r.stake;
    return false;
  });
}

/**
 * The order the wallet tries relayers in, drawn once per transaction: the price band by stake, without replacement,
 * then the rest from the lowest fee up. The same rule as orderRelayers in @moor/shielded (ADR-0029). A relayer with
 * no stake is drawn only after every staked one in the band; a band with no stake at all is drawn uniformly.
 */
export function drawRelayers(
  chain: ChainId,
  s: Symbol,
  random: (bound: bigint) => bigint = randomBelow,
): RelayerChoice[] {
  const band = relayerBand(chain, s);
  const rest = relayerChoices(chain, s).slice(band.length);
  const order: RelayerChoice[] = [];
  while (band.length > 1) {
    const total = band.reduce((sum, r) => sum + r.stake, 0n);
    order.push(
      ...band.splice(
        total > 0n ? indexByStake(band, random(total)) : Number(random(BigInt(band.length))),
        1,
      ),
    );
  }
  return [...order, ...band, ...rest];
}

export const decimalsOf = (s: Symbol) => tokenInfo(s).decimals;

export function fmt(n: number, max = 6) {
  if (!Number.isFinite(n) || n === 0) return '0';
  return n.toLocaleString('en-US', { maximumFractionDigits: max });
}

/** Number as typed input text: fixed decimals, no exponent form, no trailing zeros. */
export function toInput(n: number, decimals: number) {
  if (!(n > 0)) return '';
  const text = n.toFixed(decimals);
  if (!text.includes('.')) return text;
  // A backward scan instead of a trailing-zero regex, which backtracks polynomially (CodeQL js/polynomial-redos).
  let end = text.length;
  while (text[end - 1] === '0') end--;
  if (text[end - 1] === '.') end--;
  return text.slice(0, end);
}

/** Largest amount with these decimals that does not exceed n. */
export const floorTo = (n: number, decimals: number) =>
  Math.floor(n * 10 ** decimals) / 10 ** decimals;

export const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** A dollar figure, or a dash while the price is unknown. */
export const usdText = (n: number | null) => (n === null ? '$ —' : usd(n));

export type Activity = {
  id: string;
  chain: ChainId;
  /** Whether the action itself is readable onchain: a deposit or a payout to a 0x wallet is, a private send is not. */
  scope: 'public' | 'private';
  kind: 'Swap' | 'Send' | 'Receive' | 'Deposit' | 'Withdraw';
  title: string;
  amount: string;
  when: string;
  status: 'Completed' | 'Pending' | 'Failed';
  /** Explorer page for a real transaction. */
  link?: string;
};
