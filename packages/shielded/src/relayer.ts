import { poolAbi } from '@moor/contracts';
import { BaseError, decodeErrorResult, decodeFunctionData, getAddress } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';

import type { FeeLaneTerms, PreparedTransaction } from './tx';

/** Key of the native coin in a relayer's fee document (the registry convention the app reads). */
export const NATIVE_FEE_KEY = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

/** Version of the relayer HTTP API this client speaks (moor-relayer docs/api.md). */
export const RELAY_API_VERSION = 'v1';

/**
 * One active relayer as the app resolves it from RelayerRegistry: its address, the URL it registered, its staked MOOR
 * (`relayerInfo(address).staked`, in base units), and its fee document (`GET {url}/fees`), chain id -> lowercase token
 * address -> fee in base units.
 */
export interface RelayerListing {
  address: Address;
  url: string;
  /** Weight of this relayer in the random pick within the price band (ADR-0029). Active relayers have at least minStake. */
  stake: bigint;
  feeByChain: Readonly<Record<string, Readonly<Record<string, bigint>>>>;
}

export interface RankedRelayer {
  relayer: RelayerListing;
  /** Fixed fee in wei of the pool chain's native coin. */
  fee: bigint;
}

/**
 * Relayers that quote the native coin on `chainId`, cheapest first. The relayer fee is always paid in the native coin
 * (ADR-0022 D8), so a relayer that quotes only tokens for this chain cannot be used. Equal fees keep the input order.
 */
export function rankRelayers(
  relayers: readonly RelayerListing[],
  chainId: number,
  maxFee?: bigint,
): RankedRelayer[] {
  return relayers
    .flatMap((relayer) => {
      const fee = relayer.feeByChain[String(chainId)]?.[NATIVE_FEE_KEY];
      if (fee === undefined || fee < 0n || (maxFee !== undefined && fee > maxFee)) return [];
      return [{ relayer, fee }];
    })
    .sort((a, b) => (a.fee === b.fee ? 0 : a.fee < b.fee ? -1 : 1));
}

/** A uniform integer in [0, bound), for any bound of at least 1. */
export type RandomBelow = (bound: bigint) => bigint;

/**
 * `RandomBelow` from crypto.getRandomValues: draws as many random bits as the bound has and rejects values at or above
 * it, so every result is equally likely (each draw is accepted with probability above 1/2).
 */
export const secureRandomBelow: RandomBelow = (bound) => {
  if (bound < 1n) throw new RangeError(`cannot draw a number below ${bound}`);
  const bits = (bound - 1n).toString(2).length;
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  const topMask = 0xff >> (bytes.length * 8 - bits);
  for (;;) {
    globalThis.crypto.getRandomValues(bytes);
    bytes[0]! &= topMask;
    let value = 0n;
    for (const byte of bytes) value = (value << 8n) | BigInt(byte);
    if (value < bound) return value;
  }
};

/**
 * The highest fee in the price band: `floor(cheapest * 12 / 10)`. Fees are whole wei, so `fee <= bandCeiling(c)` is
 * exactly `10 * fee <= 12 * c`: at most 1.2 times the cheapest quote, the bound included (ADR-0028).
 */
export function bandCeiling(cheapest: bigint): bigint {
  return (cheapest * 12n) / 10n;
}

function draw(randomBelow: RandomBelow, bound: bigint): bigint {
  const value = randomBelow(bound);
  if (typeof value !== 'bigint' || value < 0n || value >= bound) {
    throw new RangeError(`randomBelow(${bound}) returned ${String(value)}`);
  }
  return value;
}

/**
 * Removes and returns one relayer from `pool`, with probability proportional to its stake. A relayer with no stake has
 * weight 0 and is drawn only once every relayer left has no stake; those are then drawn uniformly.
 */
function takeByStake(pool: RankedRelayer[], randomBelow: RandomBelow): RankedRelayer {
  if (pool.length === 1) return pool.pop()!;
  const total = pool.reduce((sum, r) => sum + r.relayer.stake, 0n);
  let index: number;
  if (total === 0n) {
    index = Number(draw(randomBelow, BigInt(pool.length)));
  } else {
    let point = draw(randomBelow, total);
    index = pool.findIndex((r) => {
      if (point < r.relayer.stake) return true;
      point -= r.relayer.stake;
      return false;
    });
  }
  return pool.splice(index, 1)[0]!;
}

/**
 * The order in which to try relayers (ADR-0028, ADR-0029). The band is every relayer quoting at most 1.2 times the
 * cheapest fee. The first relayer is drawn from the band with probability proportional to its staked MOOR, then the
 * rest of the band is drawn the same way without replacement, then those above the band follow from the lowest fee up
 * (equal fees keep the input order). A relayer outside the band is never first, whatever its stake. A fresh draw per
 * transaction, so no wallet is pinned to one relayer. Weighting by stake sends more transactions to relayers that stake
 * more, so a large staker sees a larger share of them (not measured).
 */
export function orderRelayers(
  ranked: readonly RankedRelayer[],
  randomBelow: RandomBelow = secureRandomBelow,
): RankedRelayer[] {
  if (ranked.length === 0) return [];
  for (const r of ranked) {
    if (r.relayer.stake < 0n) throw new RangeError(`negative stake for ${r.relayer.address}`);
  }
  const sorted = [...ranked].sort((a, b) => (a.fee === b.fee ? 0 : a.fee < b.fee ? -1 : 1));
  const ceiling = bandCeiling(sorted[0]!.fee);
  const band = sorted.filter((r) => r.fee <= ceiling);
  const rest = sorted.filter((r) => r.fee > ceiling);
  const drawn: RankedRelayer[] = [];
  while (band.length > 0) drawn.push(takeByStake(band, randomBelow));
  return [...drawn, ...rest];
}

/** What the app shows the user before a failover relayer may charge more than the fee they accepted. */
export interface FeeIncrease {
  /** The fee the user accepted: the first relayer's fee, or the last increase they confirmed. */
  previousFee: bigint;
  newFee: bigint;
  relayer: RelayerListing;
}

export type RelayStatus = 'pending' | 'submitted' | 'confirmed' | 'failed';

/**
 * Error codes of the relayer API (docs/api.md in moor-relayer), plus the client's own: `timeout`, `network`,
 * `unknown`, `unknown_outcome` (the notes were spent by a version whose relayer never answered) and
 * `fee_increase_declined` (the next relayer charges more than the user accepted and they did not confirm it).
 */
export type RelayErrorCode =
  | 'bad_request'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'unsupported_chain'
  | 'unsupported_pool'
  | 'relayer_must_be_zero'
  | 'unsupported_transaction'
  | 'fee_too_low'
  | 'deadline_too_soon'
  | 'ciphertext_mismatch'
  | 'simulation_failed'
  | 'conflict'
  | 'rate_limited'
  | 'gas_price_too_high'
  | 'insufficient_relayer_balance'
  | 'unavailable'
  | 'not_found'
  | 'internal'
  | 'reverted'
  | 'dropped'
  | 'timeout'
  | 'network'
  | 'unknown'
  | 'unknown_outcome'
  | 'fee_increase_declined';

export class RelayError extends Error {
  override name = 'RelayError';
  constructor(
    readonly code: RelayErrorCode,
    message: string,
    /** For `simulation_failed` and `reverted`: the Pool's custom error name when it could be decoded. */
    readonly reason?: string,
  ) {
    super(message);
  }
}

export type RelayProgress =
  | { type: 'preparing'; relayer: RelayerListing; fee: bigint; attempt: number }
  | { type: 'sending'; relayer: RelayerListing; fee: bigint; attempt: number }
  | { type: 'submitted'; relayer: RelayerListing; id: string; txHash: Hex }
  | { type: 'confirmed'; relayer: RelayerListing; id: string; txHash: Hex }
  | { type: 'failover'; relayer: RelayerListing; error: RelayError };

/** The pool, read through the app's own RPC. A relayer's word is never taken for what happened on chain. */
export interface PoolReader {
  /** True when every nullifier is marked spent (Pool.isSpent). */
  isSpent(nullifiers: readonly bigint[]): Promise<boolean>;
  /**
   * Optional dry run of the transaction before any relayer sees it; throws a RelayError when the pool would revert.
   * Without it, a transaction the pool refuses is tried on every relayer before the client gives up.
   */
  simulate?(tx: PreparedTransaction): Promise<void>;
}

export interface RelayClientOptions {
  relayers: readonly RelayerListing[];
  chainId: number;
  /** Checks outcomes on chain: a relayer that claims success is believed only once the nullifiers are spent. */
  pool: PoolReader;
  /** The pool's maxRelayerFee; relayers quoting more are skipped, since the pool would refuse their fee. */
  maxRelayerFee?: bigint;
  /** Allows plain http to localhost and 127.0.0.1, for local development. Off by default: https only. */
  allowHttp?: boolean;
  /** How long a relayer has to accept a transaction (the POST answer). Default 8 s. */
  ackTimeoutMs?: number;
  /** How long a relayer has to get an accepted transaction on chain before the next one is tried. Default 120 s. */
  confirmTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Per status request; default 5 s. */
  requestTimeoutMs?: number;
  /** Relayers to try at most, in the order of `orderRelayers`; default all of them. */
  maxAttempts?: number;
  /**
   * Asked before failing over to a relayer whose fee is above the fee the user accepted (the first relayer's fee, or
   * the last increase confirmed here). Resolve true to go on at the new fee. Without it, or when it resolves false,
   * the client stops with `fee_increase_declined`. An equal or lower fee never asks.
   */
  confirmFeeIncrease?: (increase: FeeIncrease) => Promise<boolean>;
  /** Source of randomness for picking relayers; default `secureRandomBelow`. Tests inject a fixed one. */
  randomBelow?: RandomBelow;
  onProgress?: (event: RelayProgress) => void;
  fetch?: typeof fetch;
}

export interface RelayRequest {
  /** Builds and proves the transaction for these relay terms, e.g. `(relay) => builder.send({ ...params, relay })`. */
  prepare(terms: FeeLaneTerms): Promise<PreparedTransaction>;
  /** Frees the notes of a prepared transaction that will not be used (TransactionBuilder.release). */
  release?(tx: PreparedTransaction): void;
}

export interface RelayResult {
  relayer: RelayerListing;
  id: string;
  /** As the relayer reported it. That the transaction landed is checked on chain through its nullifiers. */
  txHash: Hex;
  tx: PreparedTransaction;
}

interface Attempt {
  relayer: RelayerListing;
  tx: PreparedTransaction;
  /** Set once the relayer accepted the transaction. */
  ack?: { id: string; txHash: Hex };
}

/**
 * Sends a private send or withdrawal through one relayer at a time, picked at random within the price band, weighted
 * by stake, and then from the lowest fee up (`orderRelayers`). A failover relayer that charges more than the fee the user accepted is used
 * only after `confirmFeeIncrease` says yes. A relayer that does not accept the
 * transaction within `ackTimeoutMs`, answers with any error, or does not get it on chain within `confirmTimeoutMs`,
 * is dropped for the next one: a relayer cannot end the attempt, only the client's own checks can. Success is read
 * from the pool (the nullifiers are spent), never from a relayer's status.
 *
 * The relayer fee is bound in the proof, so the transaction is proved again when the next relayer's fee differs and
 * the same one is resent when it does not. A relayer that was given a version may still submit it later, so every new
 * version must spend at least one note of each earlier one: then at most one version can land. When proving again
 * picks other notes (a new incoming note changed the selection), the client stops with `conflict` instead.
 */
export class RelayClient {
  private readonly fetch: typeof fetch;

  constructor(private readonly options: RelayClientOptions) {
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** The relayers this client would try, in order. Each call is a new stake-weighted draw within the price band. */
  candidates(): RankedRelayer[] {
    const ordered = orderRelayers(
      rankRelayers(this.options.relayers, this.options.chainId, this.options.maxRelayerFee),
      this.options.randomBelow,
    );
    return ordered.slice(0, this.options.maxAttempts ?? ordered.length);
  }

  /**
   * `order` is a draw from `candidates()`, for an app that shows the first relayer's fee before the user accepts it;
   * by default the client draws one itself. The first relayer's fee is the accepted fee either way.
   */
  async submit(
    request: RelayRequest,
    order: readonly RankedRelayer[] = this.candidates(),
  ): Promise<RelayResult> {
    const candidates = order;
    if (candidates.length === 0) {
      throw new RelayError(
        'unsupported_chain',
        `no relayer quotes the native coin on chain ${this.options.chainId}`,
      );
    }
    const attempts: Attempt[] = [];
    let tx: PreparedTransaction | undefined;
    let last: RelayError | undefined;
    // Once a relayer may hold the transaction its notes stay reserved: it could still land.
    let maybeSent = false;
    let acceptedFee = candidates[0]!.fee;
    for (const [index, { relayer, fee }] of candidates.entries()) {
      const attempt = index + 1;
      if (fee > acceptedFee) {
        const confirmed = await this.confirmIncrease({
          previousFee: acceptedFee,
          newFee: fee,
          relayer,
        });
        if (!confirmed) {
          if (maybeSent) {
            const landed = await this.landed(attempts);
            if (landed) return landed;
          }
          if (tx && !maybeSent) request.release?.(tx);
          throw new RelayError(
            'fee_increase_declined',
            `the next relayer charges ${fee}, more than the accepted ${acceptedFee}`,
          );
        }
        acceptedFee = fee;
      }
      if (tx === undefined || tx.fees.relayerFee !== fee) {
        this.emit({ type: 'preparing', relayer, fee, attempt });
        // Freed so that proving again can pick the same notes; checkSameNotes makes sure it did.
        if (tx) request.release?.(tx);
        const next = await request.prepare({ relayerFee: fee });
        try {
          checkPrepared(next, fee);
          checkSameNotes(next, attempts);
          if (attempts.length === 0) await this.options.pool.simulate?.(next);
        } catch (error) {
          request.release?.(next);
          throw error;
        }
        tx = next;
      }
      const current: Attempt = { relayer, tx };
      attempts.push(current);
      try {
        this.emit({ type: 'sending', relayer, fee, attempt });
        current.ack = await this.post(relayer, tx);
        maybeSent = true;
        this.emit({ type: 'submitted', relayer, ...current.ack });
        const txHash = await this.awaitConfirmation(relayer, current.ack, tx);
        this.emit({ type: 'confirmed', relayer, id: current.ack.id, txHash });
        return { relayer, id: current.ack.id, txHash, tx };
      } catch (error) {
        const relayError = asRelayError(error);
        // No answer is not a no: the relayer may have the transaction and send it.
        if (relayError.code === 'timeout' || relayError.code === 'network') maybeSent = true;
        if (maybeSent) {
          const landed = await this.landed(attempts);
          if (landed) return landed;
        }
        last = relayError;
        this.emit({ type: 'failover', relayer, error: relayError });
      }
    }
    if (tx && !maybeSent) request.release?.(tx);
    throw last ?? new RelayError('unknown', 'no relayer accepted the transaction');
  }

  private emit(event: RelayProgress): void {
    this.options.onProgress?.(event);
  }

  /** A callback that throws counts as a no: the client then stops the same way. */
  private async confirmIncrease(increase: FeeIncrease): Promise<boolean> {
    const ask = this.options.confirmFeeIncrease;
    if (!ask) return false;
    try {
      return (await ask(increase)) === true;
    } catch {
      return false;
    }
  }

  /** True when this exact version landed. Its dummy inputs have nullifiers no other version shares. */
  private async spent(tx: PreparedTransaction): Promise<boolean> {
    try {
      return await this.options.pool.isSpent(tx.nullifiers);
    } catch {
      return false;
    }
  }

  private async post(
    relayer: RelayerListing,
    tx: PreparedTransaction,
  ): Promise<{ id: string; txHash: Hex }> {
    const url = endpoint(relayer.url, `/${RELAY_API_VERSION}/relay`, this.options.allowHttp);
    const body = JSON.stringify(relayBody(this.options.chainId, tx));
    const response = await this.request(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body },
      this.options.ackTimeoutMs ?? 8_000,
    );
    const json = await readJson(response);
    if (!response.ok) throw errorFrom(response.status, json);
    if (!isRecord(json) || typeof json.id !== 'string' || !isHash(json.txHash)) {
      throw new RelayError('unknown', 'the relayer answered without an id and transaction hash');
    }
    return { id: json.id, txHash: json.txHash };
  }

  private async status(relayer: RelayerListing, id: string) {
    const response = await this.request(
      endpoint(
        relayer.url,
        `/${RELAY_API_VERSION}/status/${encodeURIComponent(id)}`,
        this.options.allowHttp,
      ),
      { method: 'GET' },
      this.options.requestTimeoutMs ?? 5_000,
    );
    const json = await readJson(response);
    if (!response.ok) throw errorFrom(response.status, json);
    if (!isRecord(json) || !isStatus(json.status)) {
      throw new RelayError('unknown', 'the relayer answered with an unknown status');
    }
    const code: RelayErrorCode | undefined =
      json.code === 'reverted' || json.code === 'dropped' ? json.code : undefined;
    return {
      status: json.status,
      txHash: isHash(json.txHash) ? json.txHash : undefined,
      reason: typeof json.reason === 'string' ? json.reason : undefined,
      code,
    };
  }

  /**
   * Polls the relayer until it reports the transaction confirmed and the pool shows its nullifiers spent. A relayer
   * that reports `failed` is dropped at once; one that never gets it on chain is dropped at the deadline.
   */
  private async awaitConfirmation(
    relayer: RelayerListing,
    ack: { id: string; txHash: Hex },
    tx: PreparedTransaction,
  ): Promise<Hex> {
    const deadline = Date.now() + (this.options.confirmTimeoutMs ?? 120_000);
    const interval = this.options.pollIntervalMs ?? 1_000;
    for (;;) {
      // A status request that fails is retried until the deadline; the transaction may still confirm.
      const status = await this.status(relayer, ack.id).catch(() => undefined);
      if (status?.status === 'confirmed' && (await this.spent(tx))) {
        return status.txHash ?? ack.txHash;
      }
      if (status?.status === 'failed') {
        throw new RelayError(
          status.code ?? 'reverted',
          'the relayer reports the transaction failed',
          status.reason,
        );
      }
      if (Date.now() >= deadline) {
        if (await this.spent(tx)) return ack.txHash;
        throw new RelayError(
          'unknown',
          'the transaction did not show up on chain in time',
          'unverified',
        );
      }
      await sleep(interval);
    }
  }

  /**
   * After a failure, while a relayer may still hold an earlier version: did one of them land after all? A version
   * that landed through a relayer that never accepted it (it timed out) has no known hash, so the client reports
   * `unknown_outcome` and the app rescans instead of offering a retry.
   */
  private async landed(attempts: readonly Attempt[]): Promise<RelayResult | undefined> {
    const versions = [...new Set(attempts.map((a) => a.tx))];
    for (const version of versions) {
      if (!(await this.spent(version))) continue;
      const accepted = attempts.find((a) => a.tx === version && a.ack);
      if (accepted?.ack) {
        return { relayer: accepted.relayer, ...accepted.ack, tx: version };
      }
      throw new RelayError(
        'unknown_outcome',
        'the transaction went through, but the relayer that sent it never answered; rescan to see it',
        'NullifierAlreadySpent',
      );
    }
    return undefined;
  }

  private async request(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetch(url, {
        ...init,
        signal: controller.signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        cache: 'no-store',
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new RelayError('timeout', `the relayer did not answer within ${timeoutMs} ms`);
      }
      throw new RelayError('network', error instanceof Error ? error.message : 'request failed');
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * A PoolReader on a viem client: `isSpent` reads Pool.isSpent, `simulate` runs the call with eth_call and names the
 * Pool's custom error when the node returns revert data.
 */
export function poolReader(
  client: Pick<PublicClient, 'readContract' | 'call'>,
  pool: Address,
): PoolReader {
  return {
    async isSpent(nullifiers) {
      const spent = await Promise.all(
        nullifiers.map((n) =>
          client.readContract({ address: pool, abi: poolAbi, functionName: 'isSpent', args: [n] }),
        ),
      );
      return spent.every(Boolean);
    },
    async simulate(tx) {
      try {
        await client.call({ to: tx.to, data: tx.data });
      } catch (error) {
        const reason = revertReason(error);
        throw new RelayError(
          'simulation_failed',
          reason ? `the pool would revert with ${reason}` : 'the pool would revert',
          reason,
        );
      }
    },
  };
}

function revertReason(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const found = error.walk((e) => typeof (e as { data?: unknown }).data === 'string');
  const data = (found as { data?: Hex } | null)?.data;
  if (!data || data === '0x') return undefined;
  try {
    return decodeErrorResult({ abi: poolAbi, data }).errorName;
  } catch {
    return undefined;
  }
}

/**
 * The POST /v1/relay body: the Pool.transact arguments, numbers as decimal strings. A Private Swap adds the two
 * arguments Pool.swap takes beyond them, `swapData` and `surplusCiphertext` (provisional: ADR-0030 leaves the relayer
 * API's swap request type open).
 */
export function relayBody(chainId: number, tx: PreparedTransaction) {
  const { functionName, args } = decodeFunctionData({ abi: poolAbi, data: tx.data });
  if (functionName !== 'transact' && functionName !== 'swap') {
    throw new Error('the calldata is not a Pool.transact or Pool.swap call');
  }
  const [txn, ext] = args as unknown as [
    {
      proof: Hex;
      root: bigint;
      nullifiers: readonly bigint[];
      commitments: readonly bigint[];
      assocRoot: bigint;
    },
    {
      recipient: Address;
      relayer: Address;
      extAmount: bigint;
      relayerFee: bigint;
      refund: bigint;
      moorFee: bigint;
      deadline: bigint;
      token: Address;
      ciphertextHashes: readonly Hex[];
      swapDataHash: Hex;
    },
  ];
  const body = {
    chainId,
    pool: getAddress(tx.to),
    transaction: {
      proof: txn.proof,
      root: txn.root.toString(),
      nullifiers: txn.nullifiers.map(String),
      commitments: txn.commitments.map(String),
      assocRoot: txn.assocRoot.toString(),
    },
    extData: {
      recipient: ext.recipient,
      relayer: ext.relayer,
      extAmount: ext.extAmount.toString(),
      relayerFee: ext.relayerFee.toString(),
      refund: ext.refund.toString(),
      moorFee: ext.moorFee.toString(),
      deadline: ext.deadline.toString(),
      token: ext.token,
      ciphertextHashes: [...ext.ciphertextHashes],
      swapDataHash: ext.swapDataHash,
    },
  };
  if (functionName === 'transact') {
    const [, , ciphertexts] = args;
    return { ...body, ciphertexts: [...ciphertexts] };
  }
  const [, , swapData, ciphertexts, surplusCiphertext] = args;
  return {
    ...body,
    ciphertexts: [...ciphertexts],
    swapData: {
      tokenOut: swapData.tokenOut,
      minOut: swapData.minOut.toString(),
      path: swapData.path,
      surplusP: swapData.surplusP.toString(),
      surplusCiphertextHash: swapData.surplusCiphertextHash,
    },
    surplusCiphertext,
  };
}

function checkPrepared(tx: PreparedTransaction, fee: bigint): void {
  if (tx.kind === 'deposit' || tx.value !== 0n || tx.approval) {
    throw new Error(
      "a deposit is sent from the user's own wallet; relayers only take sends, withdrawals and swaps",
    );
  }
  if (tx.fees.relayerFee !== fee) {
    throw new Error(`prepare() built a relayer fee of ${tx.fees.relayerFee} instead of ${fee}`);
  }
  if (tx.extData.relayer !== 0n) throw new Error('ExtData.relayer must be zero');
}

/**
 * A new version must spend at least one note of every version a relayer was given, so that only one of them can
 * land. Without this, proving again after a new incoming note could spend other notes and pay the recipient twice.
 */
function checkSameNotes(tx: PreparedTransaction, attempts: readonly Attempt[]): void {
  for (const { tx: earlier } of attempts) {
    if (!earlier.nullifiers.some((n) => tx.nullifiers.includes(n))) {
      throw new RelayError(
        'conflict',
        'proving again picked other notes than a transaction a relayer may still submit; wait until its deadline passes',
      );
    }
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * `{url}` joined with an API path, keeping any path the relayer registered. https only, no credentials; plain http
 * only to localhost or 127.0.0.1 and only when `allowHttp` is set.
 */
export function endpoint(base: string, path: string, allowHttp = false): string {
  const url = new URL(base);
  const secure =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && allowHttp && LOCAL_HOSTS.has(url.hostname));
  if (!secure || url.username || url.password) {
    throw new RelayError(
      'bad_request',
      'a relayer URL must be https without credentials (http only to localhost, when allowed)',
    );
  }
  url.search = '';
  url.hash = '';
  url.pathname = `${trimTrailingSlashes(url.pathname)}${path}`;
  return url.toString();
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
}

function errorFrom(status: number, json: unknown): RelayError {
  const error = isRecord(json) && isRecord(json.error) ? json.error : undefined;
  const code =
    typeof error?.code === 'string'
      ? (error.code as RelayErrorCode)
      : status >= 500
        ? 'unavailable'
        : 'unknown';
  const message =
    typeof error?.message === 'string' ? error.message : `the relayer answered HTTP ${status}`;
  const reason = typeof error?.reason === 'string' ? error.reason : undefined;
  return new RelayError(code, message, reason);
}

function asRelayError(error: unknown): RelayError {
  if (error instanceof RelayError) return error;
  return new RelayError('unknown', error instanceof Error ? error.message : String(error));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHash(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function isStatus(value: unknown): value is RelayStatus {
  return (
    value === 'pending' || value === 'submitted' || value === 'confirmed' || value === 'failed'
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Drops trailing slashes with a linear scan (a `/\/+$/` regex is quadratic on long runs of slashes). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}
