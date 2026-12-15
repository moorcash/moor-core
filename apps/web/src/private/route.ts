import type { SwapHop } from '@moor/circuits';
import { zeroAddress, type Address, type PublicClient } from 'viem';

/**
 * Best exact-input route for a Private Swap, quoted only through the chain's own Uniswap contracts over the user's RPC
 * (ADR-0047): never a Uniswap or third-party API, which would learn what the user is about to trade. Every
 * single-hop pool of v2, v3 and hook-less v4 at the usual fee tiers is quoted, and when neither side is the wrapped
 * native coin, each two-hop route through it as well. The highest output wins.
 *
 * Typed v4 hops are tried only at the fee and tick-spacing pairs below and with no hooks; a pool at an unusual fee is
 * not found here. Hooked pools and launchpad curves come from launchpads.ts, as calls hops.
 */
export type UniswapVenue = {
  weth: Address;
  /** Uniswap v3 QuoterV2. */
  quoter: Address;
  /** Uniswap v2 Router02, read for getAmountsOut. */
  v2Router: Address;
  /** Uniswap v4 V4Quoter. */
  v4Quoter: Address;
};

export type Route = {
  amountOut: bigint;
  hops: SwapHop[];
  /** Tokens between the input and the output, router side (the wrapped native coin for ETH). */
  via: Address[];
  /** For the review: "Uniswap v3 0.05%", "Uniswap v2, then v4 0.30%". */
  label: string;
};

const V3_FEES = [100, 500, 3000, 10_000] as const;
/**
 * The standard v4 fee and tick-spacing pairs, plus the two Pools.trade launches its tokens into (0.25% with tick spacing
 * 25 or 60, no hook; checked on chain 2026-12-16).
 */
const V4_POOLS = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10_000, tickSpacing: 200 },
  { fee: 2500, tickSpacing: 25 },
  { fee: 2500, tickSpacing: 60 },
] as const;

const QUOTER_V2_ABI = [
  {
    type: 'function',
    name: 'quoteExactInputSingle',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'tokenIn', type: 'address' },
          { name: 'tokenOut', type: 'address' },
          { name: 'amountIn', type: 'uint256' },
          { name: 'fee', type: 'uint24' },
          { name: 'sqrtPriceLimitX96', type: 'uint160' },
        ],
      },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'sqrtPriceX96After', type: 'uint160' },
      { name: 'initializedTicksCrossed', type: 'uint32' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
] as const;

const V2_ROUTER_ABI = [
  {
    type: 'function',
    name: 'getAmountsOut',
    stateMutability: 'view',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'path', type: 'address[]' },
    ],
    outputs: [{ name: 'amounts', type: 'uint256[]' }],
  },
] as const;

const V4_QUOTER_ABI = [
  {
    type: 'function',
    name: 'quoteExactInputSingle',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          {
            name: 'poolKey',
            type: 'tuple',
            components: [
              { name: 'currency0', type: 'address' },
              { name: 'currency1', type: 'address' },
              { name: 'fee', type: 'uint24' },
              { name: 'tickSpacing', type: 'int24' },
              { name: 'hooks', type: 'address' },
            ],
          },
          { name: 'zeroForOne', type: 'bool' },
          { name: 'exactAmount', type: 'uint128' },
          { name: 'hookData', type: 'bytes' },
        ],
      },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
] as const;

const MAX_UINT128 = (1n << 128n) - 1n;
/**
 * Gas each quote may burn. A real swap's quote needs well under a million; a nearly empty pool can make a quoter walk
 * tick after tick until a node gives up, which on some nodes takes minutes, so every quote is capped.
 */
const QUOTE_GAS = 3_000_000n;

type Leg = { amountOut: bigint; hop: SwapHop };

const lower = (a: Address) => a.toLowerCase();

/** Every pool between `tokenIn` and `tokenOut` the venue can quote for `amountIn`; failed quotes (no pool) drop out. */
async function quoteLegs(
  client: PublicClient,
  venue: UniswapVenue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<Leg[]> {
  const quotes: Promise<Leg | null>[] = [];
  const settle = (p: Promise<bigint>, hop: SwapHop) =>
    quotes.push(
      p.then((amountOut) => (amountOut > 0n ? { amountOut, hop } : null)).catch(() => null),
    );

  settle(
    client
      .readContract({
        address: venue.v2Router,
        abi: V2_ROUTER_ABI,
        functionName: 'getAmountsOut',
        args: [amountIn, [tokenIn, tokenOut]],
      })
      .then((amounts) => amounts[1] ?? 0n),
    { version: 2 },
  );
  for (const fee of V3_FEES) {
    settle(
      client
        .simulateContract({
          address: venue.quoter,
          abi: QUOTER_V2_ABI,
          functionName: 'quoteExactInputSingle',
          gas: QUOTE_GAS,
          args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
        })
        .then((r) => r.result[0]),
      { version: 3, fee },
    );
  }
  if (amountIn <= MAX_UINT128) {
    // A wrapped-native end may be the native coin in a v4 pool key: both keys are separate pools.
    const nativeVariants =
      lower(tokenIn) === lower(venue.weth) || lower(tokenOut) === lower(venue.weth)
        ? [false, true]
        : [false];
    for (const native of nativeVariants) {
      const currencyIn = native && lower(tokenIn) === lower(venue.weth) ? zeroAddress : tokenIn;
      const currencyOut = native && lower(tokenOut) === lower(venue.weth) ? zeroAddress : tokenOut;
      const zeroForOne = lower(currencyIn) < lower(currencyOut);
      for (const { fee, tickSpacing } of V4_POOLS) {
        settle(
          client
            .simulateContract({
              address: venue.v4Quoter,
              abi: V4_QUOTER_ABI,
              functionName: 'quoteExactInputSingle',
              gas: QUOTE_GAS,
              args: [
                {
                  poolKey: {
                    currency0: zeroForOne ? currencyIn : currencyOut,
                    currency1: zeroForOne ? currencyOut : currencyIn,
                    fee,
                    tickSpacing,
                    hooks: zeroAddress,
                  },
                  zeroForOne,
                  exactAmount: amountIn,
                  hookData: '0x',
                },
              ],
            })
            .then((r) => r.result[0]),
          { version: 4, fee, tickSpacing, native },
        );
      }
    }
  }
  return (await Promise.all(quotes)).filter((q): q is Leg => q !== null);
}

const best = (legs: Leg[]): Leg | null =>
  legs.reduce<Leg | null>((top, leg) => (!top || leg.amountOut > top.amountOut ? leg : top), null);

export function hopLabel(hop: SwapHop): string {
  if (hop.version === 'calls') return 'a launchpad route';
  if (hop.version === 2) return 'v2';
  const percent = `${(hop.fee / 10_000)
    .toFixed(hop.fee % 100 === 0 ? 2 : 4)
    .replace(/0+$/, '')
    .replace(/\.$/, '')}%`;
  return `v${hop.version} ${percent}`;
}

/** The highest-output route for `amountIn`, or null when no pool of any version connects the two tokens. */
export async function bestRoute(
  client: PublicClient,
  venue: UniswapVenue,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<Route | null> {
  const direct = best(await quoteLegs(client, venue, tokenIn, tokenOut, amountIn));
  let top: Route | null = direct
    ? {
        amountOut: direct.amountOut,
        hops: [direct.hop],
        via: [],
        label: `Uniswap ${hopLabel(direct.hop)}`,
      }
    : null;

  const weth = venue.weth;
  if (lower(tokenIn) !== lower(weth) && lower(tokenOut) !== lower(weth)) {
    const first = best(await quoteLegs(client, venue, tokenIn, weth, amountIn));
    if (first) {
      const second = best(await quoteLegs(client, venue, weth, tokenOut, first.amountOut));
      if (second && (!top || second.amountOut > top.amountOut)) {
        top = {
          amountOut: second.amountOut,
          hops: [first.hop, second.hop],
          via: [weth],
          label: `Uniswap ${hopLabel(first.hop)}, then ${hopLabel(second.hop)} through WETH`,
        };
      }
    }
  }
  return top;
}
