// Experimental. Use at your own risk.
//
// Finds live MoorLimit orders from OrderPlaced logs, quotes each one on Uniswap v3 (QuoterV2) and prepares a fill
// through SwapRouter02 when the output, minus the keeper's gas cost taken as keeperFee (capped by the order's
// maxKeeperFee), still leaves the maker at least minAmountOut. No server and no dependencies: plain JSON-RPC.
//
// It prints every fill it would send. It sends only when MOOR_KEEPER_SEND=1 and MOOR_KEEPER_FROM are set, and then
// only through eth_sendTransaction on MOOR_KEEPER_SIGNER_RPC: a wallet or node that holds the key itself (Frame, a
// local node with an unlocked account, anvil). This script never reads a private key.
//
// Environment:
//   MOOR_KEEPER_RPC          JSON-RPC URL for reads (required)
//   MOOR_LIMIT_ADDRESS       deployed MoorLimit (required)
//   MOOR_KEEPER_FROM_BLOCK   first block to scan for OrderPlaced, usually the deploy block (default 0)
//   MOOR_KEEPER_LOG_RANGE    blocks per eth_getLogs request (default 10000)
//   MOOR_KEEPER_ROUTER       SwapRouter02 for this chain (default per chain id below)
//   MOOR_KEEPER_QUOTER       QuoterV2 for this chain (default per chain id below)
//   MOOR_KEEPER_WETH         wrapped native token for this chain (default per chain id below)
//   MOOR_KEEPER_GAS_MARGIN   multiplier on the estimated gas cost, in percent (default 120)
//   MOOR_KEEPER_ACCEPT_LOSS  1 to fill even when maxKeeperFee does not cover the gas cost
//   MOOR_KEEPER_SLIPPAGE_BPS router output floor below the quote, in basis points (default 50)
//   MOOR_KEEPER_FROM         keeper address; the fill is estimated and sent from it
//   MOOR_KEEPER_SEND         1 to send the fills, anything else only prints them
//   MOOR_KEEPER_SIGNER_RPC   JSON-RPC URL that signs for MOOR_KEEPER_FROM (default MOOR_KEEPER_RPC)
//
// Usage: node scripts/limit-keeper.mjs

const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
// SwapRouter02 treats address(2) as "keep the output in the router", which unwrapWETH9 then pays out.
const ROUTER_ADDRESS_THIS = '0x0000000000000000000000000000000000000002';
const FEE_TIERS = [100, 500, 3000, 10000];
const LIVE = 1n;

// Uniswap's published deployments (docs.uniswap.org). Checked on chain on 2026-12-10: each quoter has code and each
// router's WETH9() returns the wrapped native token listed here.
const CHAINS = {
  1: {
    router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  },
  10: {
    router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    weth: '0x4200000000000000000000000000000000000006',
  },
  8453: {
    router: '0x2626664c2603336E57B271c5C0b26F421741e481',
    quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
    weth: '0x4200000000000000000000000000000000000006',
  },
  42161: {
    router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    weth: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
  },
  56: {
    router: '0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2',
    quoter: '0x78D78E420Da98ad378D7799bE8f4AF69033EB077',
    weth: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  },
  4663: {
    router: '0xCaf681a66D020601342297493863E78C959E5cb2',
    quoter: '0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7',
    weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EaCAD73',
  },
  43114: {
    router: '0xbb00FF08d01D300023C629E8fFfFcb65A5a578cE',
    quoter: '0xbe0F5544EC67e9B3b2D979aaA43f18Fd87E6257F',
    weth: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7',
  },
};

// keccak256 of the signatures, computed with `cast keccak` / `cast sig` so no hashing library is needed.
const ORDER_PLACED_TOPIC = '0x08584c5605f1dab36cd3db607020cdfc75a02e0ab527a1c3fe8d58c9b194f399';
const SEL = {
  fill: '0x1ef4ef1a',
  orderStatus: '0x2dff692d',
  feeBps: '0x24a9d853',
  quoteExactInputSingle: '0xc6a5026a',
  exactInputSingle: '0x04e45aaf',
  multicall: '0xac9650d8',
  unwrapWETH9: '0x49404b7c',
  balanceOf: '0x70a08231',
  allowance: '0xdd62ed3e',
};

// ---------------------------------------------------------------- ABI encoding (static words and bytes only)

const strip = (hex) => hex.replace(/^0x/, '');
const word = (value) => {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n || n >= 1n << 256n) throw new Error(`value out of range: ${value}`);
  return n.toString(16).padStart(64, '0');
};
const padRight = (hex) => hex.padEnd(Math.ceil(hex.length / 64) * 64, '0');
const bytesTail = (hex) => word(strip(hex).length / 2) + padRight(strip(hex));

// Encodes a head of static words and dynamic `bytes` (given as { bytes: '0x..' }) with their tails.
function encodeArgs(args) {
  const headLength = args.reduce(
    (sum, a) => sum + (typeof a === 'object' ? 32 : strip(a).length / 2),
    0,
  );
  let head = '';
  let tail = '';
  for (const arg of args) {
    if (typeof arg === 'object') {
      head += word(headLength + tail.length / 2);
      tail += bytesTail(arg.bytes);
    } else {
      head += strip(arg);
    }
  }
  return head + tail;
}

const call = (selector, ...args) => selector + encodeArgs(args);

function encodeBytesArray(items) {
  let offsets = '';
  let tails = '';
  for (const item of items) {
    offsets += word(items.length * 32 + tails.length / 2);
    tails += bytesTail(item);
  }
  return word(32) + word(items.length) + offsets + tails;
}

const orderWords = (o) =>
  [o.maker, o.tokenIn, o.tokenOut, o.amountIn, o.minAmountOut, o.maxKeeperFee, o.expiry, o.nonce]
    .map(word)
    .join('');

const words = (hex) => strip(hex).match(/.{64}/g) ?? [];
const toAddress = (w) => `0x${w.slice(24)}`;

// ---------------------------------------------------------------- JSON-RPC

let rpcId = 0;
async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const body = await res.json();
  if (body.error) {
    const err = new Error(`${method}: ${body.error.message}`);
    err.data = body.error.data;
    throw err;
  }
  return body.result;
}

// ---------------------------------------------------------------- keeper

function env(name, fallback) {
  const value = process.env[name];
  if (value !== undefined && value !== '') return value;
  if (fallback === undefined) throw new Error(`missing environment variable ${name}`);
  return fallback;
}

async function main() {
  const rpcUrl = env('MOOR_KEEPER_RPC');
  const limit = env('MOOR_LIMIT_ADDRESS').toLowerCase();
  const chainId = Number(BigInt(await rpc(rpcUrl, 'eth_chainId', [])));
  const defaults = CHAINS[chainId] ?? {};
  const router = env('MOOR_KEEPER_ROUTER', defaults.router).toLowerCase();
  const quoter = env('MOOR_KEEPER_QUOTER', defaults.quoter).toLowerCase();
  const weth = env('MOOR_KEEPER_WETH', defaults.weth).toLowerCase();
  const gasMargin = BigInt(env('MOOR_KEEPER_GAS_MARGIN', '120'));
  const acceptLoss = env('MOOR_KEEPER_ACCEPT_LOSS', '') === '1';
  const slippageBps = BigInt(env('MOOR_KEEPER_SLIPPAGE_BPS', '50'));
  const from = env('MOOR_KEEPER_FROM', '').toLowerCase() || undefined;
  const send = env('MOOR_KEEPER_SEND', '') === '1';
  const signerRpc = env('MOOR_KEEPER_SIGNER_RPC', rpcUrl);
  if (send && !from) throw new Error('MOOR_KEEPER_SEND=1 needs MOOR_KEEPER_FROM');

  const ethCall = async (to, data) => rpc(rpcUrl, 'eth_call', [{ to, data }, 'latest']);
  const uint = async (to, data) => BigInt(await ethCall(to, data));

  const feeBps = await uint(limit, SEL.feeBps);
  const latest = await rpc(rpcUrl, 'eth_getBlockByNumber', ['latest', false]);
  const now = BigInt(latest.timestamp);
  const orders = await findOrders(rpcUrl, limit, BigInt(latest.number));
  console.log(`chain ${chainId}, ${orders.length} placed order(s) found`);

  for (const order of orders) {
    const tag = order.hash.slice(0, 10);
    try {
      const status = await uint(limit, SEL.orderStatus + strip(order.hash));
      if (status !== LIVE) continue;
      if (order.expiry < now) {
        console.log(`${tag} expired`);
        continue;
      }
      const balance = await uint(order.tokenIn, SEL.balanceOf + word(order.maker));
      const allowance = await uint(order.tokenIn, SEL.allowance + word(order.maker) + word(limit));
      if (balance < order.amountIn || allowance < order.amountIn) {
        console.log(`${tag} maker balance or allowance below amountIn`);
        continue;
      }

      const forwarded = order.amountIn - (order.amountIn * feeBps) / 10000n;
      const nativeOut = order.tokenOut === NATIVE;
      const quoteOut = nativeOut ? weth : order.tokenOut;
      const best = await bestQuote(ethCall, quoter, order.tokenIn, quoteOut, forwarded);
      if (!best || best.amountOut < order.minAmountOut) {
        console.log(
          `${tag} not at price: quote ${best?.amountOut ?? 0n}, maker needs ${order.minAmountOut}`,
        );
        continue;
      }

      const venueData = routerCall(
        order,
        best.fee,
        forwarded,
        nativeOut,
        weth,
        limit,
        order.minAmountOut,
      );
      // Estimate with no keeper fee: the fee only moves output between keeper and maker, so gas barely changes.
      const estimateTx = {
        from: from ?? '0x000000000000000000000000000000000000dead',
        to: limit,
        data: fillData(order, router, venueData, 0n),
      };
      const gas = BigInt(await rpc(rpcUrl, 'eth_estimateGas', [estimateTx]));
      const gasPrice = BigInt(await rpc(rpcUrl, 'eth_gasPrice', []));
      const gasCostWei = (gas * gasPrice * gasMargin) / 100n;
      const gasCostOut =
        nativeOut || quoteOut === weth
          ? gasCostWei
          : ((await bestQuote(ethCall, quoter, weth, quoteOut, gasCostWei))?.amountOut ?? null);
      if (gasCostOut === null) {
        console.log(`${tag} cannot price gas in ${quoteOut}`);
        continue;
      }

      const keeperFee = gasCostOut < order.maxKeeperFee ? gasCostOut : order.maxKeeperFee;
      if (gasCostOut > order.maxKeeperFee && !acceptLoss) {
        console.log(
          `${tag} maxKeeperFee ${order.maxKeeperFee} below gas cost ${gasCostOut}; skipped`,
        );
        continue;
      }
      if (best.amountOut - keeperFee < order.minAmountOut) {
        console.log(`${tag} quote minus keeper fee leaves the maker below minAmountOut`);
        continue;
      }

      // Keep the router floor near the quote: anything between it and the maker's minimum is what a sandwich takes.
      const nearQuote = (best.amountOut * (10000n - slippageBps)) / 10000n;
      const needed = order.minAmountOut + keeperFee;
      const floor = nearQuote > needed ? nearQuote : needed;
      const fillVenueData = routerCall(order, best.fee, forwarded, nativeOut, weth, limit, floor);
      const tx = {
        to: limit,
        data: fillData(order, router, fillVenueData, keeperFee),
        value: '0x0',
        gas: `0x${((gas * 130n) / 100n).toString(16)}`,
      };
      console.log(
        JSON.stringify(
          {
            order: order.hash,
            poolFee: best.fee,
            quotedOut: best.amountOut.toString(),
            keeperFee: keeperFee.toString(),
            makerGetsAbout: (best.amountOut - keeperFee).toString(),
            tx,
          },
          null,
          2,
        ),
      );
      if (send) {
        const hash = await rpc(signerRpc, 'eth_sendTransaction', [{ ...tx, from }]);
        console.log(`${tag} sent ${hash}`);
      }
    } catch (err) {
      console.log(`${tag} skipped: ${err.message}`);
    }
  }
}

async function findOrders(rpcUrl, limit, toBlock) {
  const range = BigInt(env('MOOR_KEEPER_LOG_RANGE', '10000'));
  const orders = [];
  for (let start = BigInt(env('MOOR_KEEPER_FROM_BLOCK', '0')); start <= toBlock; start += range) {
    const end = start + range - 1n < toBlock ? start + range - 1n : toBlock;
    const logs = await rpc(rpcUrl, 'eth_getLogs', [
      {
        address: limit,
        topics: [ORDER_PLACED_TOPIC],
        fromBlock: `0x${start.toString(16)}`,
        toBlock: `0x${end.toString(16)}`,
      },
    ]);
    for (const log of logs) {
      const [tokenOut, amountIn, minAmountOut, maxKeeperFee, expiry, nonce] = words(log.data);
      orders.push({
        hash: log.topics[1],
        maker: toAddress(strip(log.topics[2])),
        tokenIn: toAddress(strip(log.topics[3])),
        tokenOut: toAddress(tokenOut),
        amountIn: BigInt(`0x${amountIn}`),
        minAmountOut: BigInt(`0x${minAmountOut}`),
        maxKeeperFee: BigInt(`0x${maxKeeperFee}`),
        expiry: BigInt(`0x${expiry}`),
        nonce: BigInt(`0x${nonce}`),
      });
    }
  }
  return orders;
}

async function bestQuote(ethCall, quoter, tokenIn, tokenOut, amountIn) {
  let best = null;
  for (const fee of FEE_TIERS) {
    const data = call(
      SEL.quoteExactInputSingle,
      word(tokenIn),
      word(tokenOut),
      word(amountIn),
      word(fee),
      word(0),
    );
    try {
      const amountOut = BigInt(`0x${words(await ethCall(quoter, data))[0]}`);
      if (!best || amountOut > best.amountOut) best = { fee, amountOut };
    } catch {
      // No pool, or no liquidity, at this fee tier.
    }
  }
  return best;
}

// `floor` is the router's amountOutMinimum. MoorLimit itself still enforces minAmountOut after the keeper fee.
function routerCall(order, fee, forwarded, nativeOut, weth, limit, floor) {
  const swap = (recipient, tokenOut) =>
    call(
      SEL.exactInputSingle,
      word(order.tokenIn),
      word(tokenOut),
      word(fee),
      word(recipient),
      word(forwarded),
      word(floor),
      word(0),
    );
  if (!nativeOut) return swap(limit, order.tokenOut);
  const unwrap = call(SEL.unwrapWETH9, word(floor), word(limit));
  return SEL.multicall + encodeBytesArray([swap(ROUTER_ADDRESS_THIS, weth), unwrap]);
}

function fillData(order, target, venueData, keeperFee) {
  return call(SEL.fill, orderWords(order), word(target), { bytes: venueData }, word(keeperFee));
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
