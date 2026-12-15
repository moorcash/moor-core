import type { ChainId, Symbol } from './market';
import { LOCAL_CHAIN } from './localChain';
import { customTokens } from './tokens';

/**
 * Chain IDs, public RPCs and token contracts, checked against issuer docs, explorers and on-chain calls
 * on 2026-12-09. Robinhood Chain lists only Paxos USDG as a stablecoin. Only pool assets are listed: the wallet's
 * balance of each is what it can move to private. Note the Binance-Peg stablecoins on BNB Chain use 18 decimals, not 6.
 */
export const NETWORKS: Record<
  ChainId,
  {
    chainId: number;
    rpc: string;
    explorer: string;
    tokens: Partial<Record<Symbol, { address: string; decimals: number }>>;
  }
> = {
  ethereum: {
    chainId: 1,
    rpc: 'https://ethereum-rpc.publicnode.com',
    explorer: 'https://etherscan.io',
    tokens: {
      USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
      USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
      DAI: { address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18 },
      WBTC: { address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8 },
    },
  },
  arbitrum: {
    chainId: 42161,
    rpc: 'https://arb1.arbitrum.io/rpc',
    explorer: 'https://arbiscan.io',
    tokens: {
      USDC: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
      USDT: { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
      DAI: { address: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1', decimals: 18 },
      WBTC: { address: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', decimals: 8 },
    },
  },
  base: {
    chainId: 8453,
    rpc: 'https://mainnet.base.org',
    explorer: 'https://basescan.org',
    tokens: {
      USDC: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
      USDT: { address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', decimals: 6 },
      DAI: { address: '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', decimals: 18 },
    },
  },
  optimism: {
    chainId: 10,
    rpc: 'https://mainnet.optimism.io',
    explorer: 'https://optimistic.etherscan.io',
    tokens: {
      USDC: { address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 },
      USDT: { address: '0x01bFF41798a0BcF287b996046Ca68b395DbC1071', decimals: 6 },
      DAI: { address: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1', decimals: 18 },
      WBTC: { address: '0x68f180fcCe6836688e9084f035309E29Bf0A2095', decimals: 8 },
    },
  },
  robinhood: {
    chainId: 4663,
    rpc: 'https://rpc.mainnet.chain.robinhood.com',
    explorer: 'https://robinhoodchain.blockscout.com',
    tokens: {
      USDG: { address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', decimals: 6 },
    },
  },
  bnb: {
    chainId: 56,
    rpc: 'https://bsc-dataseed.bnbchain.org',
    explorer: 'https://bscscan.com',
    tokens: {
      USDC: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
      USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
      DAI: { address: '0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3', decimals: 18 },
    },
  },
  // Dev only, from `pnpm dev:chain`; unreachable unless LOCAL_CHAIN is set. The mock USDC has 6 decimals like the real one.
  local: {
    chainId: LOCAL_CHAIN?.chainId ?? 0,
    rpc: LOCAL_CHAIN?.rpc ?? '',
    explorer: '',
    tokens: LOCAL_CHAIN
      ? {
          USDC: { address: LOCAL_CHAIN.usdc, decimals: 6 },
          ...(LOCAL_CHAIN.dai ? { DAI: { address: LOCAL_CHAIN.dai, decimals: 18 } } : {}),
        }
      : {},
  },
};

export type Eip1193 = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, handler: (...args: unknown[]) => void) => void;
  isMetaMask?: boolean;
  isRabby?: boolean;
  isCoinbaseWallet?: boolean;
  isMoorTestWallet?: boolean;
};

let chosen: Eip1193 | null = null;

/** The wallet the user connected with, when it is not the browser's own (the dev-only local test wallet). */
export const setProvider = (p: Eip1193 | null) => {
  chosen = p;
};

export const injected = () => chosen ?? (window as unknown as { ethereum?: Eip1193 }).ethereum;

export function walletLabel(p: Eip1193) {
  if (import.meta.env.DEV && p.isMoorTestWallet) return 'Local test wallet';
  if (p.isRabby) return 'Rabby';
  if (p.isCoinbaseWallet) return 'Coinbase Wallet';
  if (p.isMetaMask) return 'MetaMask';
  return 'Browser wallet';
}

export async function requestAccount(p: Eip1193) {
  const accounts = (await p.request({ method: 'eth_requestAccounts' })) as string[];
  return accounts[0] ?? null;
}

/** A public RPC that hangs would otherwise leave the loading screen up for good. */
const RPC_TIMEOUT_MS = 6000;

export async function rpc(url: string, method: string, params: unknown[]) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`RPC ${res.status}`);
  const body = (await res.json()) as { result?: string; error?: { message: string } };
  if (body.error || !body.result) throw new Error(body.error?.message ?? 'Empty RPC result');
  return body.result;
}

const rpcChains = new Map<string, Promise<number>>();

/** The chain id a custom RPC reports, asked once per URL; a failed ask is retried next time. */
export function rpcChainId(url: string) {
  let id = rpcChains.get(url);
  if (!id) {
    id = rpc(url, 'eth_chainId', []).then((hex) => parseInt(hex, 16));
    id.catch(() => rpcChains.delete(url));
    rpcChains.set(url, id);
  }
  return id;
}

/**
 * The RPC to use for a chain. A custom RPC serves only the chain it reports, so a Base node never answers
 * for Arbitrum. If it can't be reached it is still used: the call then fails openly instead of quietly
 * going to a public RPC the user chose to avoid.
 */
export async function rpcFor(chain: ChainId, override?: string) {
  const net = NETWORKS[chain];
  if (!override) return net.rpc;
  const served = await rpcChainId(override).catch(() => net.chainId);
  return served === net.chainId ? override : net.rpc;
}

/** Hex base units to a display number; precise enough for showing balances, not for accounting. */
const toAmount = (hex: string, decimals: number) => {
  const v = BigInt(hex === '0x' ? '0x0' : hex);
  const scale = 10n ** BigInt(decimals);
  return Number(v / scale) + Number(v % scale) / Number(scale);
};

/** Multicall3, deployed at the same address on all six networks (checked with eth_getCode). */
export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const SEL_AGGREGATE3 = '82ad56cb';
const SEL_GET_ETH_BALANCE = '4d2301cc';
const SEL_BALANCE_OF = '70a08231';

export const hexWord = (n: number | string) =>
  (typeof n === 'number' ? n.toString(16) : n.toLowerCase().replace(/^0x/, '')).padStart(64, '0');

/** aggregate3 with allowFailure on every call; each call is a selector plus one address argument. */
export function encodeAggregate3(calls: { target: string; data: string }[]) {
  // Each Call3 tuple: target, allowFailure, offset to bytes, bytes length, 36 bytes padded to 64.
  const tupleSize = 32 * 6;
  const offsets = calls.map((_, i) => hexWord(calls.length * 32 + i * tupleSize));
  const tuples = calls.map(
    (c) => hexWord(c.target) + hexWord(1) + hexWord(0x60) + hexWord(36) + c.data.padEnd(128, '0'),
  );
  return `0x${SEL_AGGREGATE3}${hexWord(0x20)}${hexWord(calls.length)}${offsets.join('')}${tuples.join('')}`;
}

/** Decodes aggregate3's (bool success, bytes returnData)[]; a failed call comes back as null. */
export function decodeAggregate3(hex: string) {
  const data = hex.replace(/^0x/, '');
  const at = (byte: number) => parseInt(data.slice(byte * 2, byte * 2 + 64), 16);
  const arrayStart = at(0);
  const count = at(arrayStart);
  const base = arrayStart + 32;
  return Array.from({ length: count }, (_, i) => {
    const tuple = base + at(base + i * 32);
    if (!at(tuple)) return null;
    const bytesStart = tuple + at(tuple + 32);
    const length = at(bytesStart);
    return length ? `0x${data.slice((bytesStart + 32) * 2, (bytesStart + 32 + length) * 2)}` : null;
  });
}

/** Reads the native coin and the listed tokens for one address on one chain, in a single RPC call. */
export async function readBalances(
  chain: ChainId,
  native: Symbol,
  address: string,
  rpcOverride?: string,
) {
  const net = NETWORKS[chain];
  const url = await rpcFor(chain, rpcOverride);
  const owner = hexWord(address);
  const tokens = withCustom(chain, Object.entries(net.tokens) as TokenEntry[]);
  const calls = [
    { target: MULTICALL3, data: SEL_GET_ETH_BALANCE + owner },
    ...tokens.map(([, t]) => ({ target: t.address, data: SEL_BALANCE_OF + owner })),
  ];
  if (chain === 'local') return readLocalBalances(url, native, address, tokens);
  const results = decodeAggregate3(
    await rpc(url, 'eth_call', [{ to: MULTICALL3, data: encodeAggregate3(calls) }, 'latest']),
  );
  if (!results[0]) throw new Error('Native balance read failed');
  const out: Partial<Record<Symbol, number>> = { [native]: toAmount(results[0], 18) };
  // A token whose call failed is left out; one broken token must not block the rest.
  tokens.forEach(([symbol, t], i) => {
    const r = results[i + 1];
    if (r) out[symbol] = toAmount(r, t.decimals);
  });
  return out;
}

type TokenEntry = [Symbol, { address: string; decimals: number }];

/** The listed tokens, then those added by address or found in the pool (tokens.ts), each read like a listed one. */
const withCustom = (chain: ChainId, listed: TokenEntry[]): TokenEntry[] => [
  ...listed,
  ...customTokens(chain)
    .filter((c) => !listed.some(([, t]) => t.address.toLowerCase() === c.address.toLowerCase()))
    .map((c): TokenEntry => [c.label, { address: c.address, decimals: c.decimals }]),
];

/** The local chain has no Multicall3, so its balances are read one call each. */
async function readLocalBalances(
  url: string,
  native: Symbol,
  address: string,
  tokens: TokenEntry[],
) {
  const [coin, ...held] = await Promise.all([
    rpc(url, 'eth_getBalance', [address, 'latest']),
    ...tokens.map(([, t]) =>
      rpc(url, 'eth_call', [{ to: t.address, data: SEL_BALANCE_OF + hexWord(address) }, 'latest']),
    ),
  ]);
  const out: Partial<Record<Symbol, number>> = { [native]: toAmount(coin, 18) };
  tokens.forEach(([symbol, t], i) => {
    out[symbol] = toAmount(held[i] ?? '0x0', t.decimals);
  });
  return out;
}

export async function walletChainId(p: Eip1193) {
  return parseInt((await p.request({ method: 'eth_chainId' })) as string, 16);
}

/** Asks the wallet to move to a chain, adding it first if the wallet does not know it (error 4902). */
export async function switchWalletChain(p: Eip1193, chain: ChainId, name: string, native: Symbol) {
  const net = NETWORKS[chain];
  const chainId = `0x${net.chainId.toString(16)}`;
  try {
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await p.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId,
          chainName: name,
          rpcUrls: [net.rpc],
          blockExplorerUrls: [net.explorer],
          nativeCurrency: { name: native, symbol: native, decimals: 18 },
        },
      ],
    });
  }
}

/** Current gas price in native units per gas, for rough cost estimates. */
export async function gasPrice(chain: ChainId, rpcOverride?: string) {
  return toAmount(await rpc(await rpcFor(chain, rpcOverride), 'eth_gasPrice', []), 18);
}

/** True when the wallet says the user turned the request down, as opposed to it failing. */
export const isUserRejection = (e: unknown) =>
  (e as { code?: number })?.code === 4001 ||
  /user (rejected|denied)/i.test(String((e as Error)?.message));
