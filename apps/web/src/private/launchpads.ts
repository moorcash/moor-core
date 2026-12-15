import { encodeSwapPath, type SwapHop } from '@moor/circuits';
import {
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  hexToBytes,
  keccak256,
  maxUint160,
  maxUint256,
  maxUint48,
  pad,
  parseAbi,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { hopLabel, type Route } from './route';

/**
 * Routes that leave Uniswap's plain pools (ADR-0047): tokens still on a launchpad bonding curve and tokens that
 * graduated into a v4 pool with a hook. Each becomes a "calls" hop, arbitrary calls the pool's SwapAdapter runs in a
 * RouteExecutor clone made for that swap alone. Pons V2 is the launchpad supported today: a token says which factory
 * launched it and which curve it trades on, and a graduated one trades in the v4 pool Pons registers with its hook,
 * reached through Uniswap's Universal Router.
 *
 * Every candidate is priced by simulating the whole path through the adapter itself (eth_call with state overrides
 * that give a made-up caller the input), so the quote includes the curve's fee, the creator tax, a snipe tax and any
 * cap on one buy, exactly as the swap would meet them. Nothing leaves the user's RPC.
 */
export type LaunchpadVenue = {
  weth: Address;
  /** Pons V2's launch factory and the hook of its graduated pools. */
  pons: { factory: Address; hook: Address };
  universalRouter: Address;
  permit2: Address;
};

type Call = {
  target: Address;
  value: bigint;
  data: Hex;
  amountOffset: bigint;
  selfOffset: bigint;
  valueIsAmount: boolean;
};

const NONE = maxUint256;
/** Written where a call's amount goes, then found again to record its offset; the executor overwrites it. */
const AMOUNT_MARKER = BigInt(`0x${'a1'.repeat(15)}`);
/** A made-up caller for simulations; its balances exist only inside the eth_call. */
const SIMULATOR: Address = '0x00000000000000000000000000000000000c0ffe';
/** Graduated Pons V2 pools: fee 0 (the hook takes fees), tick spacing 200. */
const PONS_POOL = { fee: 0, tickSpacing: 200 } as const;
/** Gas a simulated swap may use; a curve buy and sell take well under a million. */
const SIMULATION_GAS = 6_000_000n;

const PONS_TOKEN_ABI = parseAbi([
  'function launchFactory() view returns (address)',
  'function curve() view returns (address)',
]);
const PONS_CURVE_ABI = parseAbi([
  'function graduated() view returns (bool)',
  'function pairToken() view returns (address)',
  'function buy(uint256 quoteIn, uint256 minOut, address recipient) payable returns (uint256)',
  'function sell(uint256 tokenIn, uint256 minOut, address recipient) returns (uint256)',
]);
const WETH_ABI = parseAbi(['function withdraw(uint256)']);
const PERMIT2_ABI = parseAbi([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
]);
const UNIVERSAL_ROUTER_ABI = parseAbi([
  'function execute(bytes commands, bytes[] inputs, uint256 deadline) payable',
]);
const ADAPTER_ABI = parseAbi([
  'struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }',
  'function exactInput(ExactInputParams params) payable returns (uint256 amountOut)',
]);
const CALLS_TYPE = [
  {
    type: 'tuple[][]',
    components: [
      { name: 'target', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'data', type: 'bytes' },
      { name: 'amountOffset', type: 'uint256' },
      { name: 'selfOffset', type: 'uint256' },
      { name: 'valueIsAmount', type: 'bool' },
    ],
  },
] as const;

const lower = (a: string) => a.toLowerCase();

/** Byte offset of a 32-byte word in call data, or NONE when absent. */
function offsetOf(data: Hex, word: bigint): bigint {
  const needle = pad(toHex(word), { size: 32 }).slice(2);
  const at = data.slice(2).indexOf(needle);
  return at < 0 || at % 2 !== 0 ? NONE : BigInt(at / 2);
}

const call = (
  target: Address,
  data: Hex,
  amount: boolean,
  self: boolean,
  valueIsAmount = false,
): Call => ({
  target,
  value: 0n,
  data,
  amountOffset: amount ? offsetOf(data, AMOUNT_MARKER) : NONE,
  // A recipient left as the zero address marks where the clone writes its own address.
  selfOffset: self ? BigInt(4 + 64) : NONE,
  valueIsAmount,
});

export type PonsToken = { curve: Address; graduated: boolean; quote: Address };

/** The Pons V2 curve of `token`, or null when Pons V2 did not launch it. `quote` is the router-side quote token. */
export async function ponsToken(
  client: PublicClient,
  venue: LaunchpadVenue,
  token: Address,
): Promise<PonsToken | null> {
  try {
    const factory = await client.readContract({
      address: token,
      abi: PONS_TOKEN_ABI,
      functionName: 'launchFactory',
    });
    if (lower(factory) !== lower(venue.pons.factory)) return null;
    const curve = await client.readContract({
      address: token,
      abi: PONS_TOKEN_ABI,
      functionName: 'curve',
    });
    const [graduated, pair] = await Promise.all([
      client.readContract({ address: curve, abi: PONS_CURVE_ABI, functionName: 'graduated' }),
      client.readContract({ address: curve, abi: PONS_CURVE_ABI, functionName: 'pairToken' }),
    ]);
    return { curve, graduated, quote: pair === zeroAddress ? venue.weth : pair };
  } catch {
    return null;
  }
}

/** The calls of one hop between the token's quote asset and the token, on the curve or, once graduated, its v4 pool. */
export function ponsCalls(
  venue: LaunchpadVenue,
  token: Address,
  info: PonsToken,
  buying: boolean,
): Call[] {
  const native = lower(info.quote) === lower(venue.weth);
  if (!info.graduated) {
    if (buying) {
      const buy = encodeFunctionData({
        abi: PONS_CURVE_ABI,
        functionName: 'buy',
        args: [AMOUNT_MARKER, 1n, zeroAddress],
      });
      return native
        ? [unwrap(venue), call(info.curve, buy, true, true, true)]
        : [approve(info.quote, info.curve), call(info.curve, buy, true, true)];
    }
    const sell = encodeFunctionData({
      abi: PONS_CURVE_ABI,
      functionName: 'sell',
      args: [AMOUNT_MARKER, 1n, zeroAddress],
    });
    return [approve(token, info.curve), call(info.curve, sell, true, true)];
  }
  // Graduated: the hooked v4 pool through the Universal Router (V4_SWAP: swap exact in, settle all, take all).
  const currencyQuote = native ? zeroAddress : info.quote;
  const [currency0, currency1] =
    lower(currencyQuote) < lower(token) ? [currencyQuote, token] : [token, currencyQuote];
  const payIn = buying ? currencyQuote : token;
  const takeOut = buying ? token : currencyQuote;
  const swap = encodeAbiParameters(
    [
      {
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
          { name: 'amountIn', type: 'uint128' },
          { name: 'amountOutMinimum', type: 'uint128' },
          { name: 'hookData', type: 'bytes' },
        ],
      },
    ],
    [
      {
        poolKey: {
          currency0,
          currency1,
          fee: PONS_POOL.fee,
          tickSpacing: PONS_POOL.tickSpacing,
          hooks: venue.pons.hook,
        },
        zeroForOne: lower(payIn) === lower(currency0),
        amountIn: AMOUNT_MARKER,
        amountOutMinimum: 0n,
        hookData: '0x',
      },
    ],
  );
  const settle = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [payIn, maxUint256 >> 128n],
  );
  const take = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [takeOut, 0n]);
  const input = encodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }],
    ['0x060c0f', [swap, settle, take]],
  );
  const execute = encodeFunctionData({
    abi: UNIVERSAL_ROUTER_ABI,
    functionName: 'execute',
    // The deadline is the swap's own: the Pool already refuses a late transaction.
    args: ['0x10', [input], maxUint256],
  });
  const viaRouter = call(venue.universalRouter, execute, true, false, payIn === zeroAddress);
  if (payIn === zeroAddress) return [unwrap(venue), viaRouter];
  const permit = encodeFunctionData({
    abi: PERMIT2_ABI,
    functionName: 'approve',
    args: [payIn, venue.universalRouter, maxUint160, Number(maxUint48)],
  });
  // The clone is new and dies with the swap, so an unlimited Permit2 allowance on it reaches nothing else.
  return [
    call(
      payIn,
      encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [venue.permit2, maxUint256],
      }),
      false,
      false,
    ),
    call(venue.permit2, permit, false, false),
    viaRouter,
  ];
}

const unwrap = (venue: LaunchpadVenue) =>
  call(
    venue.weth,
    encodeFunctionData({ abi: WETH_ABI, functionName: 'withdraw', args: [AMOUNT_MARKER] }),
    true,
    false,
  );

const approve = (token: Address, spender: Address) =>
  call(
    token,
    encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, AMOUNT_MARKER] }),
    true,
    false,
  );

function callsHop(calls: Call[]): SwapHop {
  return { version: 'calls', route: hexToBytes(encodeAbiParameters(CALLS_TYPE, [[calls]])) };
}

/**
 * Storage slots that hold a token's balance and allowance mappings, found by probing: plain contracts keep them near
 * slot 0, OpenZeppelin's upgradeable v4 contracts at 51 and 52 (Robinhood Chain's WETH), and OpenZeppelin v5's at
 * its ERC-7201 namespace and the slot after (the tokenized stocks, AAPL among them).
 */
const slotCache = new Map<string, { balance: bigint; allowance: bigint } | null>();
const OZ_ERC20_NAMESPACE = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
const SLOT_CANDIDATES = [
  ...Array.from({ length: 12 }, (_, i) => BigInt(i)),
  51n,
  52n,
  101n,
  151n,
  201n,
  OZ_ERC20_NAMESPACE,
  OZ_ERC20_NAMESPACE + 1n,
];

const mapSlot = (key: Address, index: bigint) =>
  keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [key, index]));
const nestedSlot = (owner: Address, spender: Address, index: bigint) =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'bytes32' }],
      [spender, mapSlot(owner, index)],
    ),
  );

async function tokenSlots(client: PublicClient, token: Address, spender: Address) {
  const key = lower(token);
  if (slotCache.has(key)) return slotCache.get(key)!;
  const probe = 0x1234567890n;
  const value = pad(toHex(probe), { size: 32 });
  let found: { balance: bigint; allowance: bigint } | null = null;
  for (const i of SLOT_CANDIDATES) {
    if (found) break;
    const balance = await client
      .readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [SIMULATOR],
        stateOverride: [{ address: token, stateDiff: [{ slot: mapSlot(SIMULATOR, i), value }] }],
      })
      .catch(() => 0n);
    if (balance !== probe) continue;
    for (const j of [i + 1n, ...SLOT_CANDIDATES]) {
      const allowance = await client
        .readContract({
          address: token,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [SIMULATOR, spender],
          stateOverride: [
            { address: token, stateDiff: [{ slot: nestedSlot(SIMULATOR, spender, j), value }] },
          ],
        })
        .catch(() => 0n);
      if (allowance === probe) {
        found = { balance: i, allowance: j };
        break;
      }
    }
  }
  slotCache.set(key, found);
  return found;
}

/** What the adapter pays out for `path`, simulated from a made-up caller that holds and approved the input. */
export async function simulatePath(
  client: PublicClient,
  adapter: Address,
  tokenIn: Address,
  amountIn: bigint,
  path: Uint8Array,
): Promise<bigint | null> {
  const slots = await tokenSlots(client, tokenIn, adapter);
  if (!slots) return null;
  const value = pad(toHex(amountIn), { size: 32 });
  try {
    const { data } = await client.call({
      account: SIMULATOR,
      to: adapter,
      gas: SIMULATION_GAS,
      data: encodeFunctionData({
        abi: ADAPTER_ABI,
        functionName: 'exactInput',
        args: [{ path: toHex(path), recipient: SIMULATOR, amountIn, amountOutMinimum: 1n }],
      }),
      stateOverride: [
        {
          address: tokenIn,
          stateDiff: [
            { slot: mapSlot(SIMULATOR, slots.balance), value },
            { slot: nestedSlot(SIMULATOR, adapter, slots.allowance), value },
          ],
        },
      ],
    });
    return data ? BigInt(data.slice(0, 66)) : null;
  } catch {
    return null;
  }
}

/**
 * The best launchpad route between two router-side tokens, or null when neither is a Pons V2 token. A Pons token
 * trades against its quote asset directly, and against anything else through the quote asset, using `typed` (the
 * plain Uniswap router quote) for the other leg.
 */
export async function launchpadRoute(
  client: PublicClient,
  venue: LaunchpadVenue,
  adapter: Address,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  typed: (tokenIn: Address, tokenOut: Address, amountIn: bigint) => Promise<Route | null>,
): Promise<Route | null> {
  const [outInfo, inInfo] = await Promise.all([
    ponsToken(client, venue, tokenOut),
    ponsToken(client, venue, tokenIn),
  ]);
  if (!outInfo && !inInfo) return null;
  const label = (info: PonsToken) => (info.graduated ? 'its Pons v4 pool' : 'the Pons curve');
  const candidates: { hops: SwapHop[]; via: Address[]; label: string }[] = [];

  if (outInfo && inInfo) {
    // Pons to Pons: sell into the first token's quote asset, then buy with it (same quote asset only).
    if (lower(inInfo.quote) === lower(outInfo.quote)) {
      candidates.push({
        hops: [
          callsHop(ponsCalls(venue, tokenIn, inInfo, false)),
          callsHop(ponsCalls(venue, tokenOut, outInfo, true)),
        ],
        via: [inInfo.quote],
        label: `Sold on ${label(inInfo)}, bought on ${label(outInfo)}`,
      });
    }
  } else if (outInfo) {
    const hop = callsHop(ponsCalls(venue, tokenOut, outInfo, true));
    if (lower(tokenIn) === lower(outInfo.quote))
      candidates.push({ hops: [hop], via: [], label: `Bought on ${label(outInfo)}` });
    else {
      const first = await typed(tokenIn, outInfo.quote, amountIn);
      if (first && first.via.length === 0) {
        candidates.push({
          hops: [first.hops[0]!, hop],
          via: [outInfo.quote],
          label: `${first.label}, then bought on ${label(outInfo)}`,
        });
      }
    }
  } else if (inInfo) {
    const hop = callsHop(ponsCalls(venue, tokenIn, inInfo, false));
    if (lower(tokenOut) === lower(inInfo.quote))
      candidates.push({ hops: [hop], via: [], label: `Sold on ${label(inInfo)}` });
    else {
      // The second leg's input is only known once the sale runs, so it is quoted on a simulated sale.
      const sold = await simulatePath(
        client,
        adapter,
        tokenIn,
        amountIn,
        encodeSwapPath([tokenIn, inInfo.quote].map(BigInt), [hop]),
      );
      const second = sold ? await typed(inInfo.quote, tokenOut, sold) : null;
      if (second && second.via.length === 0) {
        candidates.push({
          hops: [hop, second.hops[0]!],
          via: [inInfo.quote],
          label: `Sold on ${label(inInfo)}, then ${hopLabel(second.hops[0]!)}`,
        });
      }
    }
  }

  let best: Route | null = null;
  for (const c of candidates) {
    const path = encodeSwapPath([tokenIn, ...c.via, tokenOut].map(BigInt), c.hops);
    const amountOut = await simulatePath(client, adapter, tokenIn, amountIn, path);
    if (amountOut && (!best || amountOut > best.amountOut)) best = { amountOut, ...c };
  }
  return best;
}
