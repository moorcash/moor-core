import {
  FeeNoteError,
  FollowUpError,
  IndexedDbStore,
  InsufficientFundsError,
  InvalidAddressError,
  KEY_ROOT_NOTICE,
  NATIVE_FEE_KEY,
  RelayClient,
  RelayError,
  Scanner,
  StaleStoreError,
  StoreConflictError,
  StoreError,
  TransactionBuilder,
  deriveShieldedKeys,
  depositVault,
  encodeAddress,
  evmChain,
  keyRootFromSignature,
  keyRootTypedData,
  newPaymentAddress,
  payFollowUps,
  poolReader,
  readPoolContext,
  rpcEventSource,
  tokenAssetId,
  verifyKeyRootSignatures,
  workerProver,
  type FeeIncrease,
  type FeeLaneTerms,
  type IndexedDbStoreOptions,
  type PoolEventSource,
  type PlannedPayment,
  type PreparedTransaction,
  type ProveStage,
  type RankedRelayer,
  type RelayProgress,
  type RelayerListing,
  type ShieldedKeys,
} from '@moor/shielded';
import { poolAbi, vaultAbi } from '@moor/contracts';
import { swapFeeOf } from '@moor/circuits';
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  custom,
  decodeErrorResult,
  defineChain,
  erc20Abi,
  getAddress,
  http,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { NO_ROUTE } from '../lib/market';
import type { PoolChain, PoolToken } from '../lib/poolChains';
import { addCustomToken, customTokenAt, customTokens, readToken } from '../lib/tokens';
import { launchpadRoute } from './launchpads';
import { bestRoute, type Route } from './route';
import { markBypassing, wentThroughRouter } from '../lib/bypass';
import { fromUnits, toUnits } from '../lib/units';

/**
 * The MOOR engine for one deployed pool (poolChains.ts): keys from a wallet signature, a scanner over the pool's
 * events, and deposits, private sends, withdrawals and Private Swaps proved in a worker with the chain's proving key
 * (the ceremony's on Robinhood Chain, the UNSAFE test key on the local chain). Sends, withdrawals and swaps go through
 * a relayer when one is picked, otherwise from the connected wallet. Swaps trade any token with a Uniswap v2, v3 or
 * hook-less v4 pool through the pool's SwapAdapter, routed by on-chain quotes (route.ts, ADR-0047), or through the
 * TEST-ONLY fixed-price router on a plain local chain. The scan (notes, tree, sent history) is kept in IndexedDB, sealed with a key from the viewing keys, so a
 * reload resumes where it stopped; the keys themselves are never stored and come back from the signature.
 */

export { KEY_ROOT_NOTICE };

export type Progress = (note: string) => void;
/** 'ETH', a listed token's symbol, or the label of a token added by address (tokens.ts). */
export type LocalToken = string;
export type LocalBalances = Partial<Record<LocalToken, number>>;
/** `proofs` counts every proof the action needed: merges, the action itself and any follow-up sends. */
export type Done = { proofSeconds: number; txHash: Hex; relayer: Address | null; proofs: number };
/**
 * How a payment spends the notes: `merges` extra transactions first when more than two notes are needed.
 * `mixesLabels`: the notes come from more than one deposit, so the result can no longer be shown to come from one
 * deposit in a published set (ADR-0034).
 */
export type LocalPlan = { notes: number; merges: number; mixesLabels: boolean };
/** A payment to someone else's MOOR address, recovered from the chain with the outgoing viewing key. */
export type LocalSent = {
  id: string;
  to: string;
  amount: number;
  token: LocalToken;
  time: number | null;
  viaSwap: boolean;
};
/** A payment someone else made to this account. */
export type LocalReceived = { id: string; amount: number; token: LocalToken; time: number | null };
/** One of this account's Private Swaps, from the pool's public SwapExecuted event and its own notes. */
export type LocalSwap = {
  id: string;
  from: LocalToken;
  to: LocalToken;
  entered: number;
  amountOut: number;
  kept: number;
  time: number | null;
};
/** The venue's price for the amount entered, after the 0.20% swap fee comes out of it. */
export type LocalQuote = {
  amountOut: bigint;
  out: number;
  swapFee: number;
  /** Which pools the swap goes through, as the review shows it; null on the test router. */
  route: string | null;
};
/** A Private Swap as the review shows it: who is paid inside the swap's proof and who by follow-up sends. */
export type LocalSwapPlan = LocalPlan & {
  inProof: number;
  followUps: number;
  followUpSends: number;
  change: number;
};
export type LocalSwapParams = {
  from: LocalToken;
  to: LocalToken;
  /** The amount entered, as typed. */
  amount: string;
  minOut: bigint;
  recipients: { to: string; amount: string }[];
};
/** Where a Private Swap is: combining notes, the swap itself, then each follow-up send. */
export type SwapStep = { phase: 'merge' | 'swap' | 'followUp'; index: number; total: number };
/**
 * The swap went through but some follow-up sends did not. `retry` syncs, then pays only the recipients not yet seen
 * paid; while an earlier send may still land it throws this error again instead. It can be called again.
 */
export class FollowUpsUnpaidError extends Error {
  readonly swapDone: Done;
  readonly unpaid: number;
  readonly retry: (progress: Progress) => Promise<Done>;
  /** A send to some of them went out but is not confirmed: it may still land, so the retry waits for it. */
  readonly pending: boolean;
  constructor(
    swapDone: Done,
    unpaid: number,
    retry: (progress: Progress) => Promise<Done>,
    pending: boolean,
    options?: ErrorOptions,
  ) {
    super(
      pending
        ? `The swap went through, but ${unpaid} recipient${unpaid > 1 ? 's are' : ' is'} not confirmed paid. A private send went out and may still land, so MOOR waits for it before paying anyone again.`
        : `The swap went through, but ${unpaid} recipient${unpaid > 1 ? 's were' : ' was'} not paid yet.`,
      options,
    );
    this.swapDone = swapDone;
    this.unpaid = unpaid;
    this.retry = retry;
    this.pending = pending;
  }
}
/**
 * The wallet broadcast the transaction but its receipt never came back (a timeout or a dropped RPC). It may still land,
 * so its notes stay held and the app asks for a sync instead of offering a retry.
 */
export class UnconfirmedError extends Error {
  constructor(cause: unknown) {
    super(
      "Sent from your wallet, but MOOR couldn't confirm it. It may still go through: sync your balance in a minute before you try again.",
      { cause },
    );
  }
}
/**
 * Submit through these relayers, tried in this order (the draw the review showed). `confirmFeeIncrease` asks the
 * user before a later relayer charges more.
 */
export type LocalRelay = {
  order: { address: string }[];
  confirmFeeIncrease: (increase: {
    previousFee: number;
    newFee: number;
    relayer: string;
  }) => Promise<boolean>;
};

/**
 * The test router names every pool fee tier the same, so one v3 hop at the 0.30% tier stands for any route. A Uniswap
 * route is the one its quote found best (route.ts).
 */
const TEST_FEE = 3000;

const TEST_ROUTER_ABI = [
  {
    type: 'function',
    name: 'quote',
    stateMutability: 'view',
    inputs: [
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'amountIn', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

/** Readable messages for the pool's custom errors; anything else shows its own name. */
const POOL_ERRORS: Record<string, string> = {
  NullifierAlreadySpent:
    'These private funds were already spent. Your balance has been synced, so try again.',
  UnknownRoot: 'The pool moved on while this was being prepared. Try again.',
  InvalidProof: 'The pool rejected the proof. Nothing was sent.',
  DepositCapExceeded: 'That is more than the pool takes in one deposit.',
  'Too little received':
    'The price moved below your minimum, so nothing was swapped. Get a fresh quote and try again.',
  slippage_too_tight:
    'The relayer wants more room for the price to move. Raise your price protection a little, or send it from your wallet.',
  swap_reverted:
    'A swap spending these funds failed with this relayer recently. Send it from your wallet, or try later.',
};

/** Thrown with the wallet's own 4001 code, so the review sheet shows its usual "you rejected" message. */
class RejectedError extends Error {
  code = 4001;
}

const STAGE_NOTES: Record<ProveStage, string> = {
  loading: 'Loading the proving key…',
  witness: 'Preparing proof…',
  proving: 'Proving (about 5 s)…',
};

/** The router's own revert string below minOut, which decodeErrorResult cannot name. */
const isTooLittle = (e: unknown) => e instanceof Error && e.message.includes('Too little received');

const isRejection = (e: unknown) =>
  e instanceof BaseError
    ? !!e.walk((x) => (x as { code?: number }).code === 4001)
    : (e as { code?: number })?.code === 4001;

function poolError(e: unknown): string | null {
  if (!(e instanceof BaseError)) return null;
  const data = (
    e.walk((x) => typeof (x as { data?: unknown }).data === 'string') as { data?: Hex } | null
  )?.data;
  if (!data) return null;
  try {
    const name = decodeErrorResult({ abi: poolAbi, data }).errorName;
    return POOL_ERRORS[name] ?? `The pool refused it (${name}). Nothing was sent.`;
  } catch {
    return null;
  }
}

export type LocalPool = Awaited<ReturnType<typeof openLocalPool>>;

/**
 * Asks the wallet for the key-root signature twice (the engine checks the wallet signs the same way each time, or the
 * keys could not be recovered later), derives this chain's keys and scans the pool once.
 */
export async function openLocalPool(
  chain: PoolChain,
  provider: Parameters<typeof custom>[0],
  owner: string,
  listRelayers: () => readonly RelayerListing[] = () => [],
  rpcUrl: string = chain.rpc,
  /** The registry's relay router for this chain; a relayer that sends around it is not offered again. */
  relayRouter: string | null = null,
) {
  const network = defineChain({
    id: chain.chainId,
    name: chain.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const account = getAddress(owner);
  const client = createPublicClient({
    chain: network,
    transport: http(rpcUrl),
    pollingInterval: chain.id === 'local' ? 250 : 1_000,
  });
  // A route quote asks about twenty pools at once, so it goes in a few batched requests, each given time for a node
  // that has to fetch pool state first (a fork, a cold public node).
  const quoteClient = createPublicClient({
    chain: network,
    transport: http(rpcUrl, { batch: { batchSize: 8 }, timeout: 30_000 }),
  });
  const wallet = createWalletClient({ account, chain: network, transport: custom(provider) });

  const typed = keyRootTypedData(chain.chainId);
  let signatures: [Hex, Hex];
  try {
    signatures = [await wallet.signTypedData(typed), await wallet.signTypedData(typed)];
  } catch (e) {
    if (isRejection(e)) throw new RejectedError('You rejected the signature in your wallet.');
    throw e;
  }
  await verifyKeyRootSignatures({ address: account, chainId: chain.chainId, signatures });
  const keys = deriveShieldedKeys(keyRootFromSignature(signatures[0]), evmChain(chain.chainId));

  const pool = await readPoolContext(client, chain.pool);
  const { store, scanner } = await openScan(
    keys,
    pool.domain,
    rpcEventSource(client, pool.address),
    { keys, pool: pool.address },
    chain,
  );

  // The worker keeps the proving key after its first proof; the progress line follows the step it is on.
  let onStage: (stage: ProveStage) => void = () => {};
  const prover = workerProver({
    worker: new Worker(new URL('./prover.worker.ts', import.meta.url), { type: 'module' }),
    wasm: chain.proving.wasm,
    zkey: chain.proving.zkey,
    onProgress: (stage) => onStage(stage),
  });
  const builder = new TransactionBuilder({
    keys,
    pool,
    scanner,
    prover,
    holds: await store.loadHolds(),
    // Saved so a reload in the middle of a payment does not pick the notes it is already spending.
    onHoldsChange: (holds) => void store.saveHolds(holds).catch(() => undefined),
  });
  /** The listed tokens and every token added by address or found in the pool, read fresh each time. */
  const poolTokens = (): PoolToken[] => [
    ...chain.tokens,
    ...customTokens(chain.id)
      .filter((c) => !chain.tokens.some((t) => t.address.toLowerCase() === c.address.toLowerCase()))
      .map((c) => ({ symbol: c.label, address: c.address, decimals: c.decimals })),
  ];
  const tokens = (): LocalToken[] => ['ETH', ...poolTokens().map((t) => t.symbol)];
  const tokenAddress = (token: LocalToken): Address => {
    if (token === 'ETH') return zeroAddress;
    const found = poolTokens().find((t) => t.symbol === token);
    if (!found)
      throw new Error(
        `${token} is not a token MOOR knows on ${chain.name}. Add it by address first.`,
      );
    return found.address;
  };
  const decimalsOf = (token: LocalToken) =>
    token === 'ETH' ? 18 : (poolTokens().find((t) => t.symbol === token)?.decimals ?? 18);
  /** The pool's swap router, the SwapAdapter, read once: launchpad quotes simulate their path through it. */
  let adapter: Promise<Address> | null = null;
  const adapterAddress = () =>
    (adapter ??= client.readContract({
      address: pool.address,
      abi: poolAbi,
      functionName: 'swapRouter',
    }));
  /** The route each pair and amount last quoted best at, so the swap takes the route its quote showed. */
  const bestRoutes = new Map<string, Route>();
  const routeKey = (from: LocalToken, to: LocalToken, entered: bigint) =>
    `${from}>${to}:${entered}`;
  /** Planning only counts notes, so any route will do; the swap itself refuses to run without its quote's route. */
  const routeOf = (from: LocalToken, to: LocalToken, entered: bigint, forSwap: boolean) => {
    if (chain.swap?.kind !== 'uniswap') return { fees: [TEST_FEE] };
    const route = bestRoutes.get(routeKey(from, to, entered));
    if (!route) {
      if (forSwap) throw new Error('Get a price quote before you swap.');
      return { fees: [TEST_FEE] };
    }
    return { hops: route.hops, via: route.via };
  };
  const assetMap = () =>
    new Map(
      tokens().map((t) => [
        t === 'ETH' ? pool.feeAsset : tokenAssetId(pool.chain, tokenAddress(t)),
        t,
      ]),
    );
  const assetOf = (token: LocalToken) =>
    token === 'ETH' ? pool.feeAsset : tokenAssetId(pool.chain, tokenAddress(token));
  const tokenOf = (address: Address): LocalToken | null =>
    tokens().find((t) => tokenAddress(t).toLowerCase() === address.toLowerCase()) ?? null;
  const units = (token: LocalToken, amount: string) => toUnits(amount, decimalsOf(token));
  const seconds = (time: bigint | undefined) => (time === undefined ? null : Number(time));

  const freshAddress = () => encodeAddress(newPaymentAddress(keys));

  const readable = (e: unknown) => {
    if (e instanceof FeeNoteError)
      return new Error(
        'The relayer fee is paid from one separate private ETH note, and none of yours covers it. Use a little less ETH, or send it from your wallet.',
        { cause: e },
      );
    if (e instanceof InsufficientFundsError)
      return new Error('Not enough in your private balance for that.', { cause: e });
    if (e instanceof InvalidAddressError)
      return new Error("That MOOR address isn't valid on this network.", { cause: e });
    if (e instanceof RelayError) return new Error(relayMessage(e), { cause: e });
    if (e instanceof RangeError)
      return new Error(`MOOR can't build that: ${e.message}.`, { cause: e });
    return new Error(
      `The proof failed: ${e instanceof Error ? e.message : String(e)}. Nothing was sent.`,
      { cause: e },
    );
  };

  /** Builds and proves; the time covers note selection, encryption and the proof, as the user waits for it. */
  const timed = async (progress: Progress, build: () => Promise<PreparedTransaction>) => {
    onStage = (stage) => progress(STAGE_NOTES[stage]);
    const start = performance.now();
    try {
      const tx = await build();
      return { tx, proofSeconds: (performance.now() - start) / 1000 };
    } finally {
      onStage = () => {};
    }
  };

  const planned = <T>(plan: () => T): T => {
    try {
      return plan();
    } catch (e) {
      throw readable(e);
    }
  };
  const relayOf = (relayFee: number) =>
    relayFee > 0 ? { relay: { relayerFee: toUnits(relayFee.toFixed(18), 18) } } : {};

  const prepare = async (progress: Progress, build: () => Promise<PreparedTransaction>) => {
    try {
      return await timed(progress, build);
    } catch (e) {
      throw readable(e);
    }
  };

  const confirm = async (hash: Hex, what: string) => {
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${what} failed onchain.`);
  };

  /** Approval first for a token deposit, then a dry run so a pool refusal shows before the wallet asks, then the send. */
  const submit = async (tx: PreparedTransaction, progress: Progress) => {
    try {
      if (tx.approval) {
        const vault = await depositVault(client, tx.to, tx.approval.token);
        const token = tokenOf(tx.approval.token) ?? 'token';
        progress(`Approve ${token} in your wallet…`);
        const approval = await wallet.writeContract({
          address: tx.approval.token,
          abi: erc20Abi,
          functionName: 'approve',
          args: [vault, tx.approval.amount],
        });
        progress('Waiting for the approval…');
        await confirm(approval, `The ${token} approval`);
      }
      await client.call({ account, to: tx.to, data: tx.data, value: tx.value });
      progress('Confirm in your wallet…');
      const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, value: tx.value });
      progress('Waiting for the network…');
      let replaced = false;
      let status: 'success' | 'reverted';
      try {
        const receipt = await client.waitForTransactionReceipt({
          hash,
          onReplaced: (r) => {
            replaced = r.reason !== 'repriced';
          },
        });
        status = receipt.status;
      } catch (e) {
        throw new UnconfirmedError(e);
      }
      // Cancelled or replaced in the wallet: its nonce went to another transaction, so this one can never land.
      if (replaced)
        throw new Error('The transaction was replaced in your wallet. Nothing was sent.');
      if (status !== 'success') throw new Error('The transaction failed onchain.');
      return hash;
    } catch (e) {
      if (e instanceof UnconfirmedError) throw e;
      if (isRejection(e)) throw new RejectedError('Rejected in the wallet.');
      const refused = poolError(e) ?? (isTooLittle(e) ? POOL_ERRORS['Too little received'] : null);
      if (refused) {
        await scanner.sync().catch(() => undefined);
        throw new Error(refused, { cause: e });
      }
      throw e;
    }
  };

  /** From the connected wallet: the wallet is the public sender. */
  const selfRun = async (
    progress: Progress,
    build: (relay?: FeeLaneTerms) => Promise<PreparedTransaction>,
  ): Promise<Done> => {
    const { tx, proofSeconds } = await prepare(progress, () => build());
    let txHash: Hex;
    try {
      txHash = await submit(tx, progress);
    } catch (e) {
      // Refused, rejected, replaced or reverted: the notes were not spent, so a retry may pick them again. A broadcast
      // whose outcome is unknown keeps them held until the scanner sees them spent or the proof's deadline passes.
      if (!(e instanceof UnconfirmedError)) builder.release(tx);
      throw e;
    }
    progress('Syncing your private balance…');
    await scanner.sync();
    return { proofSeconds, txHash, relayer: null, proofs: 1 };
  };

  /** Notes a relayer that sent around the relay router, so its stake burn was skipped (ADR-0043 F3). */
  const checkRoute = async (hash: Hex, relayer: string) => {
    if (!relayRouter) return;
    const sent = await client.getTransaction({ hash }).catch(() => null);
    if (sent && !wentThroughRouter(sent.to, relayRouter)) markBypassing(relayer);
  };

  /**
   * Through the relayers in the order the review drew: the proof binds each one's fee, a failed relayer hands over to
   * the next (asking first if it costs more), and success is read from the pool, not from the relayer.
   */
  const relayedRun = async (
    progress: Progress,
    build: (relay?: FeeLaneTerms) => Promise<PreparedTransaction>,
    relay: LocalRelay,
  ): Promise<Done> => {
    const relayers = listRelayers();
    const byAddress = new Map(relayers.map((r) => [r.address.toLowerCase(), r]));
    const order: RankedRelayer[] = relay.order.flatMap(({ address }) => {
      const listing = byAddress.get(address.toLowerCase());
      const fee = listing?.feeByChain[String(chain.chainId)]?.[NATIVE_FEE_KEY];
      return listing && fee !== undefined ? [{ relayer: listing, fee }] : [];
    });
    const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
    const onProgress = (e: RelayProgress) => {
      if (e.type === 'sending') progress(`Handing it to relayer ${short(e.relayer.address)}…`);
      else if (e.type === 'submitted') progress('The relayer sent it. Waiting for the network…');
      else if (e.type === 'failover')
        progress(`Relayer ${short(e.relayer.address)} didn't get it through. Trying the next one…`);
    };
    const relayClient = new RelayClient({
      relayers,
      chainId: chain.chainId,
      pool: poolReader(client, pool.address),
      allowHttp: true,
      confirmFeeIncrease: (inc: FeeIncrease) =>
        relay.confirmFeeIncrease({
          previousFee: Number(inc.previousFee) / 1e18,
          newFee: Number(inc.newFee) / 1e18,
          relayer: short(inc.relayer.address),
        }),
      onProgress,
    });
    let proofSeconds = 0;
    try {
      const result = await relayClient.submit(
        {
          prepare: async (terms) => {
            const step = await timed(progress, () => build(terms));
            proofSeconds = step.proofSeconds;
            return step.tx;
          },
          release: (tx) => builder.release(tx),
        },
        order,
      );
      progress('Syncing your private balance…');
      await scanner.sync();
      void checkRoute(result.txHash, result.relayer.address);
      return { proofSeconds, txHash: result.txHash, relayer: result.relayer.address, proofs: 1 };
    } catch (e) {
      if (e instanceof RelayError && e.reason) await scanner.sync().catch(() => undefined);
      throw readable(e);
    }
  };

  const runOne = (
    progress: Progress,
    build: (relay?: FeeLaneTerms) => Promise<PreparedTransaction>,
    relay?: LocalRelay | null,
  ) => {
    // Only a null relay means the user chose to send from the wallet; an empty order must not fall back to it.
    if (!relay) return selfRun(progress, build);
    if (relay.order.length === 0)
      throw new Error('No relayer can send this now. Nothing was sent.');
    return relayedRun(progress, build, relay);
  };

  /**
   * Merges first when the payment needs more than two notes (each merge a full transaction the scanner must see
   * before the next), then the payment itself. Every step is sent the same way as the payment.
   */
  const pay = async (
    progress: Progress,
    plan: () => LocalPlan,
    merge: (relay?: FeeLaneTerms) => Promise<PreparedTransaction>,
    build: (relay?: FeeLaneTerms) => Promise<PreparedTransaction>,
    relay?: LocalRelay | null,
    onStep?: (step: SwapStep) => void,
  ): Promise<Done> => {
    let total: number;
    try {
      total = plan().merges;
    } catch (e) {
      throw readable(e);
    }
    let seconds = 0;
    for (let step = 1; step <= total; step++) {
      onStep?.({ phase: 'merge', index: step, total });
      const note = (text: string) => progress(`Combining notes (${step} of ${total}): ${text}`);
      seconds += (await runOne(note, merge, relay)).proofSeconds;
    }
    const done = await runOne(progress, build, relay);
    return { ...done, proofSeconds: done.proofSeconds + seconds, proofs: total + 1 };
  };

  const swapParams = (p: LocalSwapParams, forSwap = false) => ({
    tokenIn: tokenAddress(p.from),
    tokenOut: tokenAddress(p.to),
    amount: units(p.from, p.amount),
    minOut: p.minOut,
    route: routeOf(p.from, p.to, units(p.from, p.amount), forSwap),
    recipients: p.recipients.map((r) => ({ to: r.to.trim(), amount: units(p.to, r.amount) })),
  });

  /**
   * Pays the swap's recipients that did not fit in its proof, one follow-up private send per three, each sent the
   * same way as the swap. A failure leaves the swap done and hands back a retry for the recipients still unpaid.
   *
   * Provisional: ADR-0030 leaves open how follow-up sends are ordered and retried. Here they go in the order entered,
   * share the swap's relayer draw, wait up to two minutes each to be seen, and are retried only when the user asks.
   * A retry first syncs and crosses off every recipient a follow-up of this swap already paid, and waits while an
   * earlier send may still land (its notes held), so nobody is paid twice.
   */
  const followUp = async (
    swapTx: PreparedTransaction,
    swapDone: Done,
    progress: Progress,
    relay: LocalRelay | null | undefined,
    onStep?: (step: SwapStep) => void,
  ): Promise<Done> => {
    const owed = swapTx.swap?.followUps ?? [];
    if (owed.length === 0) return swapDone;
    const total = Math.ceil(owed.length / 3);
    let done = swapDone;
    let sent = 0;
    // A follow-up send that failed but may still land: no retry while its notes are held and unspent.
    let inFlight: PreparedTransaction | undefined;

    /** The owed recipients no follow-up of this swap has paid yet, read from the outgoing payments the scanner found. */
    const notPaidYet = (): PlannedPayment[] => {
      const record = scanner.swaps().find((s) => s.commitment === swapTx.commitments[0]);
      if (!record) return [...owed];
      const paid = new Map<string, number>();
      for (const p of scanner.sent()) {
        if (!p.followUp || p.swap !== record.position) continue;
        const key = `${p.recipient}:${p.value}`;
        paid.set(key, (paid.get(key) ?? 0) + 1);
      }
      return owed.filter((p) => {
        const key = `${encodeAddress(p.to)}:${p.amount}`;
        const count = paid.get(key) ?? 0;
        if (count > 0) paid.set(key, count - 1);
        return count === 0;
      });
    };

    const mayStillLand = (tx: PreparedTransaction) => {
      const unspent = new Set(scanner.notes().map((n) => n.nullifier));
      const now = BigInt(Math.floor(Date.now() / 1000));
      const holds = builder.holds;
      return tx.spends.some(
        (n) => unspent.has(n.nullifier) && (holds.get(n.nullifier) ?? 0n) >= now,
      );
    };

    const attempt = async (
      pending: readonly PlannedPayment[],
      progressNow: Progress,
    ): Promise<Done> => {
      const first = total - Math.ceil(pending.length / 3);
      try {
        await payFollowUps({
          builder,
          scanner,
          swap: { ...swapTx, swap: { ...swapTx.swap!, followUps: pending } },
          pollMs: 250,
          timeoutMs: 120_000,
          submit: async (prepareSend) => {
            const index = first + sent + 1;
            onStep?.({ phase: 'followUp', index, total });
            // The review's step list names the send; the button keeps the short note so it fits a phone.
            const step = await runOne(progressNow, prepareSend, relay);
            done = {
              ...done,
              proofSeconds: done.proofSeconds + step.proofSeconds,
              proofs: done.proofs + 1,
              txHash: step.txHash,
            };
          },
          onSent: () => {
            sent++;
          },
        });
        return done;
      } catch (e) {
        if (!(e instanceof FollowUpError)) throw e;
        sent = 0;
        inFlight = e.prepared;
        throw new FollowUpsUnpaidError(done, e.remaining.length, retry, inFlight !== undefined, {
          cause: e.cause ?? e,
        });
      }
    };

    const retry = async (progressNow: Progress): Promise<Done> => {
      progressNow('Checking who is already paid…');
      await scanner.sync();
      const pending = notPaidYet();
      if (inFlight && mayStillLand(inFlight))
        throw new FollowUpsUnpaidError(done, pending.length, retry, true);
      inFlight = undefined;
      if (pending.length === 0) return done;
      return attempt(pending, progressNow);
    };

    return attempt(owed, progress);
  };

  // Every token that already has a vault here becomes known before the first balance read, so notes of a token
  // someone swapped into for this account show up without adding it by hand. A failure only leaves them unnamed.
  await discoverTokens(client, chain, pool.address).catch(() => undefined);

  return {
    account,
    /** The chain this pool is on, so a session never shows it on another. */
    chain: chain.id,
    /** The chain has the router Private Swap goes through. */
    canSwap: !!chain.swap,
    /** Where quotes come from: Uniswap's own contracts, or the local chain's TEST-ONLY router. */
    venue: chain.swap?.kind ?? null,
    /**
     * How many deposits and swaps have brought `token` into the pool: a rough size of the crowd its private holders
     * hide in. Null for the native coin and listed tokens, or when the logs cannot be read.
     */
    crowd: async (token: LocalToken): Promise<number | null> => {
      if (token === 'ETH' || chain.tokens.some((t) => t.symbol === token)) return null;
      try {
        const vault = await client.readContract({
          address: pool.address,
          abi: poolAbi,
          functionName: 'vaultOf',
          args: [tokenAddress(token)],
        });
        if (vault === zeroAddress) return 0;
        const head = await client.getBlockNumber();
        let count = 0;
        for (let from = chain.fromBlock; from <= head; from += chain.pageSize) {
          const to = from + chain.pageSize - 1n < head ? from + chain.pageSize - 1n : head;
          const logs = await client.getLogs({
            address: vault,
            events: vaultEvents,
            fromBlock: from,
            toBlock: to,
          });
          count += logs.length;
        }
        return count;
      } catch {
        return null;
      }
    },
    freshAddress,
    balances: (): LocalBalances =>
      Object.fromEntries(
        tokens().map((t) => [t, fromUnits(scanner.balance(assetOf(t)), decimalsOf(t))]),
      ),
    /** Number of new notes found for this account. */
    sync: async () => (await scanner.sync()).found.length,
    /** Payments sent to other MOOR addresses, newest first. */
    sent: (): LocalSent[] =>
      scanner
        .sent()
        .reverse()
        .flatMap((p) => {
          const token = assetMap().get(p.assetId);
          if (!token) return [];
          return [
            {
              id: `sent-${p.position}`,
              to: p.recipient,
              amount: fromUnits(p.value, decimalsOf(token)),
              token,
              time: seconds(p.time),
              viaSwap: p.swap !== undefined,
            },
          ];
        }),
    /** Payments from other people, newest first. */
    received: (): LocalReceived[] =>
      scanner
        .notes({ includeSpent: true })
        .filter((n) => n.received)
        .reverse()
        .flatMap((n) => {
          const token = assetMap().get(n.note.assetId);
          if (!token) return [];
          return [
            {
              id: `recv-${n.position}`,
              amount: fromUnits(n.note.value, decimalsOf(token)),
              token,
              time: seconds(n.time),
            },
          ];
        }),
    /** This account's Private Swaps, newest first. */
    swaps: (): LocalSwap[] =>
      scanner
        .swaps()
        .reverse()
        .flatMap((s) => {
          const from = tokenOf(s.tokenIn);
          const to = tokenOf(s.tokenOut);
          if (!from || !to) return [];
          return [
            {
              id: `swap-${s.position}`,
              from,
              to,
              entered: fromUnits(s.amountIn + s.swapFee, decimalsOf(from)),
              amountOut: fromUnits(s.amountOut, decimalsOf(to)),
              kept: fromUnits(s.kept, decimalsOf(to)),
              time: seconds(s.time),
            },
          ];
        }),
    /** Null without a swap venue or for an amount the 0.20% swap fee would eat. */
    quoteSwap: async (
      from: LocalToken,
      to: LocalToken,
      amount: string,
    ): Promise<LocalQuote | null> => {
      if (!chain.swap || from === to) return null;
      const entered = units(from, amount);
      const swapFee = swapFeeOf(entered);
      if (entered - swapFee <= 0n) return null;
      const venue = chain.swap;
      const routerToken = (t: LocalToken) => (t === 'ETH' ? venue.weth : tokenAddress(t));
      const amountIn = entered - swapFee;
      let amountOut: bigint;
      let label: string | null = null;
      if (venue.kind === 'test') {
        amountOut = await client.readContract({
          address: venue.router,
          abi: TEST_ROUTER_ABI,
          functionName: 'quote',
          args: [routerToken(from), routerToken(to), amountIn],
        });
      } else {
        const typed = (a: Address, b: Address, amount: bigint) =>
          bestRoute(quoteClient, venue, a, b, amount);
        // Uniswap's plain pools, and a launchpad curve or hooked pool when either side is a Pons token; the higher
        // output wins.
        const [plain, launchpad] = await Promise.all([
          typed(routerToken(from), routerToken(to), amountIn),
          adapterAddress().then((adapter) =>
            launchpadRoute(
              quoteClient,
              venue,
              adapter,
              routerToken(from),
              routerToken(to),
              amountIn,
              typed,
            ),
          ),
        ]);
        const route =
          plain && launchpad
            ? launchpad.amountOut > plain.amountOut
              ? launchpad
              : plain
            : (plain ?? launchpad);
        if (!route) throw new Error(NO_ROUTE);
        bestRoutes.set(routeKey(from, to, entered), route);
        amountOut = route.amountOut;
        label = route.label;
      }
      return {
        amountOut,
        out: fromUnits(amountOut, decimalsOf(to)),
        swapFee: fromUnits(swapFee, decimalsOf(from)),
        route: label,
      };
    },
    /**
     * Throws the same readable error as the swap when the balance or the terms do not work. `relayFee` (native coin,
     * per transaction) checks that a separate native note can pay the swap's fee lane.
     */
    planSwap: (params: LocalSwapParams, relayFee = 0): LocalSwapPlan => {
      try {
        const plan = builder.planSwap({ ...swapParams(params), ...relayOf(relayFee) });
        return {
          notes: plan.notes,
          merges: plan.merges,
          mixesLabels: plan.mixesLabels,
          inProof: plan.inProof.length,
          followUps: plan.followUps.length,
          followUpSends: plan.followUpSends,
          change: fromUnits(plan.change, decimalsOf(params.from)),
        };
      } catch (e) {
        throw readable(e);
      }
    },
    /**
     * Merges first when the input needs more than four notes, then the swap, then a follow-up private send for every
     * three recipients beyond the proof's slots. Each step goes the same way: the relayers in the drawn order, or the
     * wallet.
     */
    swap: async (
      params: LocalSwapParams,
      progress: Progress,
      relay?: LocalRelay | null,
      onStep?: (step: SwapStep) => void,
    ): Promise<Done> => {
      const swap = swapParams(params, true);
      // The one that landed: a failover proves the swap again for the next relayer's fee.
      const landed: { tx?: PreparedTransaction } = {};
      const done = await pay(
        progress,
        () => builder.planSwap(swap),
        (terms) =>
          builder.merge({
            token: swap.tokenIn,
            amount: swap.amount,
            ...(terms ? { relay: terms } : {}),
          }),
        async (terms) => {
          onStep?.({ phase: 'swap', index: 1, total: 1 });
          landed.tx = await builder.swap({
            ...swap,
            ...(terms ? { relay: { relayerFee: terms.relayerFee } } : {}),
          });
          return landed.tx;
        },
        relay,
        onStep,
      );
      return landed.tx ? followUp(landed.tx, done, progress, relay, onStep) : done;
    },
    /**
     * Throws the same readable error as a payment when the balance cannot cover it. `relayFee` (native coin, per
     * transaction) checks that a separate native note can pay the fee lane, as planSwap does.
     */
    planSend: (token: LocalToken, amount: string, relayFee = 0): LocalPlan =>
      planned(() =>
        builder.planSend({
          token: tokenAddress(token),
          amount: units(token, amount),
          ...relayOf(relayFee),
        }),
      ),
    planWithdraw: (token: LocalToken, amount: string, relayFee = 0): LocalPlan =>
      planned(() =>
        builder.planWithdraw({
          token: tokenAddress(token),
          amount: units(token, amount),
          ...relayOf(relayFee),
        }),
      ),
    deposit: (token: LocalToken, amount: string, progress: Progress) =>
      selfRun(progress, () =>
        builder.deposit({ token: tokenAddress(token), amount: units(token, amount) }),
      ),
    send: (
      to: string,
      token: LocalToken,
      amount: string,
      progress: Progress,
      relay?: LocalRelay | null,
    ) => {
      const params = { token: tokenAddress(token), amount: units(token, amount) };
      return pay(
        progress,
        () => builder.planSend(params),
        (terms) => builder.merge({ ...params, ...(terms ? { relay: terms } : {}) }),
        (terms) => builder.send({ ...params, to: to.trim(), ...(terms ? { relay: terms } : {}) }),
        relay,
      );
    },
    /** `amount` is the amount entered; the 0.10% MOOR fee comes out of it and the recipient gets the rest. */
    withdraw: (
      recipient: string,
      token: LocalToken,
      amount: string,
      progress: Progress,
      relay?: LocalRelay | null,
    ) => {
      const params = { token: tokenAddress(token), amount: units(token, amount) };
      return pay(
        progress,
        () => builder.planWithdraw(params),
        // A native withdrawal's relayer fee comes from its fee lane, so the merge covers only what the notes pay.
        (terms) =>
          builder.merge({
            ...params,
            amount: params.amount - (token === 'ETH' ? (terms?.relayerFee ?? 0n) : 0n),
            ...(terms ? { relay: terms } : {}),
          }),
        (terms) =>
          builder.withdraw({
            ...params,
            recipient: getAddress(recipient.trim()),
            ...(terms ? { relay: terms } : {}),
          }),
        relay,
      );
    },
    /** Stops the proving worker and closes the store; the keys go with this object. */
    close: () => {
      prover.terminate();
      store.close();
    },
  };
}

/**
 * Resumes the saved scan, or starts over when it cannot be used: a restarted local chain redeploys the pool at the
 * same address, so the old chain's scan opens and must be thrown away. Everything the store holds is found again on
 * chain; only the time of the rescan is lost.
 */
const vaultEvents = vaultAbi.filter(
  (item) => item.type === 'event' && (item.name === 'Deposited' || item.name === 'SwapCredited'),
);

/** Adds every token with a vault in the pool that is neither listed nor added yet, named from its own contract. */
async function discoverTokens(client: PublicClient, chain: PoolChain, poolAddress: Address) {
  const held = await client.readContract({
    address: poolAddress,
    abi: poolAbi,
    functionName: 'tokens',
  });
  const known = (address: string) =>
    chain.tokens.some((t) => t.address.toLowerCase() === address.toLowerCase()) ||
    customTokenAt(chain.id, address) !== null;
  for (const address of held) {
    if (known(address)) continue;
    const token = await readToken(client, address).catch(() => null);
    if (token) addCustomToken(chain.id, token);
  }
}

async function openScan(
  keys: ShieldedKeys,
  domain: bigint,
  source: PoolEventSource,
  storeOptions: IndexedDbStoreOptions,
  chain: PoolChain,
) {
  const attempt = async () => {
    const store = await IndexedDbStore.open(storeOptions);
    try {
      const scanner = await Scanner.open({
        keys,
        domain,
        source,
        store,
        confirmations: chain.confirmations,
        startBlock: chain.fromBlock,
        pageSize: chain.pageSize,
      });
      await scanner.sync();
      return { store, scanner };
    } catch (e) {
      store.close();
      throw e;
    }
  };
  try {
    return await attempt();
  } catch (e) {
    // Another tab saved first: its pages are good, read them again.
    if (e instanceof StoreConflictError) return attempt();
    if (!(e instanceof StoreError || e instanceof StaleStoreError)) throw e;
    await IndexedDbStore.delete(storeOptions);
    return attempt();
  }
}

function relayMessage(e: RelayError): string {
  switch (e.code) {
    case 'fee_increase_declined':
      return 'Stopped before a pricier relayer. Nothing was sent.';
    case 'unknown_outcome':
      return 'A relayer may still send this. Check your balance in a minute before you try again.';
    case 'conflict':
      return 'Your notes changed while this was being sent. Try again.';
    default:
      return (
        (e.reason && POOL_ERRORS[e.reason]) ||
        `No relayer got it through (${e.code}). Nothing was sent.`
      );
  }
}
