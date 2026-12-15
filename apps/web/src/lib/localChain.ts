/**
 * Dev only: a local Anvil chain running a real MOOR pool on UNSAFE test keys, set up by `pnpm dev:chain`, which
 * writes these values to .env.development.local. Always null in a production build, so that network never shows.
 */
export type LocalChain = {
  rpc: string;
  chainId: number;
  pool: `0x${string}`;
  usdc: `0x${string}`;
  /** The chain's own RelayerRegistry, set when `pnpm dev:chain` also runs a local relayer; null otherwise. */
  registry: `0x${string}` | null;
  /** A second mock token, so a swap between two stablecoins can be tried; null on an older dev chain. */
  dai: `0x${string}` | null;
  /**
   * The TEST-ONLY fixed-price router the pool swaps through and the wrapped native coin it names for ETH. Both or
   * neither: without them the local chain has no Private Swap.
   */
  swap: { router: `0x${string}`; weth: `0x${string}` } | null;
};

const env = import.meta.env;
const address = (v: unknown) =>
  typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v.trim())
    ? (v.trim() as `0x${string}`)
    : null;

const swapVenue = (router: `0x${string}` | null, weth: `0x${string}` | null) =>
  router && weth ? { router, weth } : null;

function read(): LocalChain | null {
  const pool = address(env.VITE_MOOR_POOL_LOCAL);
  const usdc = address(env.VITE_MOOR_USDC_LOCAL);
  if (!pool || !usdc) return null;
  return {
    rpc: String(env.VITE_MOOR_LOCAL_RPC || 'http://127.0.0.1:8545'),
    chainId: Number(env.VITE_MOOR_LOCAL_CHAIN_ID || 31337),
    pool,
    usdc,
    registry: address(env.VITE_MOOR_REGISTRY_LOCAL),
    dai: address(env.VITE_MOOR_DAI_LOCAL),
    swap: swapVenue(address(env.VITE_MOOR_SWAP_ROUTER_LOCAL), address(env.VITE_MOOR_WETH_LOCAL)),
  };
}

export const LOCAL_CHAIN: LocalChain | null = import.meta.env.DEV ? read() : null;
