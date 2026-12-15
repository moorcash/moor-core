import { ROBINHOOD_UNISWAP } from './robinhoodVenues';
/**
 * Dev only: a local Anvil chain running a real MOOR pool on UNSAFE test keys, set up by `pnpm dev:chain`, which
 * writes these values to .env.development.local. Always null in a production build, so that network never shows.
 */
export type LocalChain = {
  rpc: string;
  chainId: number;
  pool: `0x${string}`;
  /** The block the pool was deployed in: 0 on a fresh chain, near the head on a fork. */
  fromBlock: bigint;
  usdc: `0x${string}`;
  /** The chain's own RelayerRegistry, set when `pnpm dev:chain` also runs a local relayer; null otherwise. */
  registry: `0x${string}` | null;
  /** A second mock token, so a swap between two stablecoins can be tried; null on an older dev chain. */
  dai: `0x${string}` | null;
  /**
   * How the pool swaps: the TEST-ONLY fixed-price router and the wrapped native coin it names for ETH, or, on a dev
   * chain that forks Robinhood Chain, the real WETH and Uniswap's quoters (the pool's SwapAdapter routes to Uniswap
   * itself). Null: no Private Swap.
   */
  swap:
    | { kind: 'test'; router: `0x${string}`; weth: `0x${string}` }
    | ({ kind: 'uniswap' } & typeof ROBINHOOD_UNISWAP)
    | null;
};

const env = import.meta.env;

const address = (v: unknown) =>
  typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v.trim())
    ? (v.trim() as `0x${string}`)
    : null;

function swapVenue(): LocalChain['swap'] {
  const weth = address(env.VITE_MOOR_WETH_LOCAL);
  const router = address(env.VITE_MOOR_SWAP_ROUTER_LOCAL);
  const quoter = address(env.VITE_MOOR_QUOTER_LOCAL);
  const v2Router = address(env.VITE_MOOR_V2_ROUTER_LOCAL);
  const v4Quoter = address(env.VITE_MOOR_V4_QUOTER_LOCAL);
  if (!weth) return null;
  // A fork of Robinhood Chain: its own Uniswap and Pons contracts, at their Robinhood addresses.
  if (quoter && v2Router && v4Quoter) return { kind: 'uniswap', ...ROBINHOOD_UNISWAP };
  return router ? { kind: 'test', router, weth } : null;
}

function read(): LocalChain | null {
  const pool = address(env.VITE_MOOR_POOL_LOCAL);
  const usdc = address(env.VITE_MOOR_USDC_LOCAL);
  if (!pool || !usdc) return null;
  return {
    rpc: String(env.VITE_MOOR_LOCAL_RPC || 'http://127.0.0.1:8545'),
    chainId: Number(env.VITE_MOOR_LOCAL_CHAIN_ID || 31337),
    pool,
    fromBlock: /^\d+$/.test(String(env.VITE_MOOR_LOCAL_FROM_BLOCK ?? ''))
      ? BigInt(String(env.VITE_MOOR_LOCAL_FROM_BLOCK))
      : 0n,
    usdc,
    registry: address(env.VITE_MOOR_REGISTRY_LOCAL),
    dai: address(env.VITE_MOOR_DAI_LOCAL),
    swap: swapVenue(),
  };
}

export const LOCAL_CHAIN: LocalChain | null = import.meta.env.DEV ? read() : null;
