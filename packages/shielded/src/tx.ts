import {
  ASSOC_TREE_DEPTH,
  BLS12_381_R,
  DIVERSIFIER_BYTES,
  FEE_OUTPUT_SLOT,
  MAIN_OUTPUTS,
  assetIdOf,
  buildJoinSplit,
  diversifiedOwner,
  diversifierToField,
  dummyNote,
  encodeSwapPath,
  encodeV3Path,
  PUBLIC_INPUTS,
  depositLabel,
  extDataHash,
  isFieldElement,
  mainOutputLabel,
  MAX_VALUE,
  noteOwnerCommitment,
  noteRcm,
  outputRho,
  signedPublicAmount,
  spendNullifier,
  swapDataHash,
  swapFeeOf,
  bytesToBigIntLE,
} from '@moor/circuits';
import type {
  ExtData,
  IncrementalMerkleTree,
  JoinSplitRequest,
  Note,
  SpendInput,
  SwapData,
  SwapHop,
} from '@moor/circuits';
import { poolAbi } from '@moor/contracts';
import { randomBytes } from '@noble/hashes/utils';
import { encodeFunctionData, getAddress, hexToBytes, isAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';

import { decodeAddress } from './address';
import { toHex } from './bytes';
import type { ChainRef } from './chain';
import { ciphertextHash, encryptNote, encryptSurplusNote } from './encryption';
import { depositFeeOf, moorFeeOf } from './fees';
import { followUpMemo } from './follow-up-memo';
import { newPaymentAddress } from './keys';
import type { PaymentAddress, ShieldedKeys } from './keys';
import { encodeProof } from './proof';
import type { Prover } from './proof';
import { SURPLUS_OUTPUT_INDEX } from './scanner';
import type { Scanner } from './scanner';
import type { Holds, OwnedNote } from './store';

/** The immutable facts of one pool deployment that every transaction binds (`readPoolContext` in rpc.ts). */
export interface PoolContext {
  address: Address;
  chain: ChainRef;
  domain: bigint;
  /** asset_id of the native coin, the fee lane's asset. */
  feeAsset: bigint;
  /** The wrapped native coin the pool's router path names for the native coin (Pool.wrappedNative); swaps only. */
  wrappedNative?: Address;
}

/** asset_id of a token on the pool's chain; the zero address is the native coin (Pool.assetId). */
export function tokenAssetId(chain: ChainRef, token: Address): bigint {
  return assetIdOf(chain.chainFamily, chain.chainId, hexToBytes(getAddress(token)));
}

/**
 * Native coin the fee lane pays when someone else submits the transaction. Self-submission pays nothing here and the
 * fee lane carries dummies. A relayer client would quote these terms and receive the PreparedTransaction; that client
 * is not built yet (see TransactionSubmitter).
 */
export interface FeeLaneTerms {
  relayerFee: bigint;
  /** Native coin for a fresh withdrawal recipient's gas; withdrawals only. */
  refund?: bigint;
}

/** One payment to a MOOR address; the recipient receives exactly `amount`. */
export interface Payment {
  to: PaymentAddress | string;
  amount: bigint;
  memo?: Uint8Array;
}

/** A payment whose address is decoded and checked for the pool's chain. */
export interface PlannedPayment {
  to: PaymentAddress;
  amount: bigint;
  memo?: Uint8Array;
}

/** Recipients one private send pays: every main output but the change (ADR-0030 P3: four main outputs). */
export const PAYMENTS_PER_SEND = MAIN_OUTPUTS - 1;

/** A Private Swap's terms (ADR-0030 P4 to P6, proposal 5.2 and 5.3). */
export interface SwapParams {
  /** `address(0)`: the native coin. */
  tokenIn: Address;
  tokenOut: Address;
  /** The amount entered E, in tokenIn: the 0.20% swap fee comes out of it and the router receives the rest. */
  amount: bigint;
  /**
   * The smallest output accepted, in tokenOut: the router's amountOutMinimum and the total of the proof's
   * output-asset notes, which is public. How the app sets it from a quote and slippage is its own choice.
   */
  minOut: bigint;
  /**
   * The route, with the tokens between tokenIn and tokenOut, if any: `hops` names each hop's Uniswap pool (v2, v3 or
   * hook-less v4, ADR-0047); `fees` alone is an all-v3 route, one fee tier per hop.
   */
  route: { fees?: readonly number[]; hops?: readonly SwapHop[]; via?: readonly Address[] };
  /**
   * Option A (ADR-0018 R8): MOOR addresses paid in tokenOut, each exactly the amount entered, at most minOut in all;
   * whatever is not assigned stays in this account's own note. Those that fit are paid in the swap's proof, the rest
   * by private sends right after it (ADR-0030 P4).
   */
  recipients?: readonly Payment[];
  /** Through a relayer: its fee, from the fee lane in the native coin, which pays no MOOR fee. */
  relay?: Omit<FeeLaneTerms, 'refund'>;
}

/** How a swap would spend notes and pay its recipients (TransactionBuilder.planSwap). */
export interface SwapPlan extends SpendPlan {
  amountIn: bigint;
  swapFee: bigint;
  /** Recipients paid inside the swap's proof, in the order entered. */
  inProof: readonly PlannedPayment[];
  /** Recipients paid by follow-up sends after the swap, in the order entered. */
  followUps: readonly PlannedPayment[];
  /** Follow-up sends needed, PAYMENTS_PER_SEND recipients each. */
  followUpSends: number;
  /** This account's own output-asset note in the proof: minOut minus what the in-proof recipients get. */
  ownOut: bigint;
  /** What comes back to this account in tokenIn. */
  change: bigint;
}

/** What a prepared Private Swap binds beyond ExtData, and how its recipients are paid. */
export interface PreparedSwap {
  /** Pool.SwapData, hashed into ExtData.swapDataHash. */
  data: SwapData;
  /** The surplus note's ciphertext, logged by the pool only when the router pays above minOut. */
  surplusCiphertext: Uint8Array;
  tokenIn: Address;
  tokenOut: Address;
  amountEntered: bigint;
  amountIn: bigint;
  swapFee: bigint;
  minOut: bigint;
  recipients: readonly PlannedPayment[];
  followUps: readonly PlannedPayment[];
}

export interface PreparedTransaction {
  /** A merge is a send to this account's own new address: on chain it looks like any private send. */
  kind: 'deposit' | 'send' | 'withdraw' | 'merge' | 'swap';
  /** Pool.transact (or, for a swap, Pool.swap) call: send `data` to `to` with `value` wei. */
  to: Address;
  data: Hex;
  value: bigint;
  /** A token deposit pulls from the sender, so the token's vault needs this allowance first. */
  approval?: { token: Address; amount: bigint };
  extData: ExtData;
  nullifiers: readonly [bigint, bigint, bigint];
  /** Main outputs 0 to 3, then the fee output (ADR-0030: four main outputs). */
  commitments: readonly [bigint, bigint, bigint, bigint, bigint];
  /** The notes this transaction spends; they show as spent once the scanner sees the nullifiers. */
  spends: readonly OwnedNote[];
  /**
   * MOOR fee in the main lane's asset (0.15% on a deposit or withdrawal, 0.20% on a swap); the relayer fee and refund
   * the fee lane pays in native coin carry none (ADR-0033 F1).
   */
  fees: { moorFee: bigint; relayerFee: bigint; refund: bigint };
  /** Root of the association set the proof used, 0 for none (ADR-0034). */
  assocRoot: bigint;
  /** Set on a Private Swap. */
  swap?: PreparedSwap;
}

/**
 * Hands a PreparedTransaction to the chain. `walletSubmitter` (submit.ts) sends it from the user's own wallet; a
 * relayer submitter, which would post the same calldata to a relayer that pays the gas and takes `relayerFee`
 * (binding ANY, ADR-0017), is the planned second implementation.
 */
export interface TransactionSubmitter {
  submit(tx: PreparedTransaction): Promise<Hex>;
}

export class InsufficientFundsError extends Error {
  override name = 'InsufficientFundsError';
}

/**
 * No single native-coin note outside the main lane's inputs covers the fee lane (the relayer fee and any refund), even
 * if the native balance as a whole does.
 */
export class FeeNoteError extends InsufficientFundsError {
  override name = 'FeeNoteError';
}

/**
 * How a send or withdrawal would spend this account's notes. A join-split has two main inputs, so a payment that needs
 * more notes first runs `merges` merge transactions (`TransactionBuilder.merge`), each joining two notes into one.
 * Every merge is a full transaction: proved, submitted, and seen by the scanner before the next step.
 */
export interface SpendPlan {
  /** Notes that together cover the amount, largest first. */
  notes: number;
  /** Merge transactions needed before the payment; zero when two notes or fewer cover it. */
  merges: number;
  /**
   * The notes come from more than one deposit label, so the new notes get a mixed label that no published set is
   * expected to hold (ADR-0034 C3). The wallet should say so before going ahead.
   */
  mixesLabels: boolean;
}

interface OutputPlan {
  value: bigint;
  recipient: PaymentAddress;
  memo?: Uint8Array;
  /** 'out': a note in the swap's output asset (the circuit's private selector). Default 'in'. */
  asset?: 'in' | 'out';
}

interface SwapTerms {
  tokenIn: Address;
  tokenOut: Address;
  assetOut: bigint;
  amountEntered: bigint;
  minOut: bigint;
  path: Uint8Array;
  recipients: readonly PlannedPayment[];
  followUps: readonly PlannedPayment[];
}

interface Plan {
  kind: PreparedTransaction['kind'];
  assetId: bigint;
  mainInputs: OwnedNote[];
  /** At most MAIN_OUTPUTS; the builder pads the rest with zero-value notes to this account. */
  mainOutputs: OutputPlan[];
  ext: Omit<ExtData, 'relayer' | 'deadline' | 'ciphertextHashes' | 'swapDataHash'>;
  swap?: SwapTerms;
  /**
   * Proves the labels against this association set (ADR-0034); root 0 (no proof) when omitted. Every input, the fee
   * note included, was chosen with a label the set holds.
   */
  associationSet?: IncrementalMerkleTree;
}

export interface TransactionBuilderOptions {
  keys: ShieldedKeys;
  pool: PoolContext;
  /** A synced scanner for this account and pool: the tree to prove against and the notes to spend. */
  scanner: Scanner;
  prover: Prover;
  /** Seconds a prepared transaction stays valid (ExtData.deadline); default one hour. */
  validFor?: bigint;
  now?: () => bigint;
  /** Holds saved before a reload (ShieldedStore.loadHolds), so notes still in flight are not picked again. */
  holds?: Holds;
  /** Called whenever the holds change, to save them (ShieldedStore.saveHolds). */
  onHoldsChange?: (holds: Holds) => void;
}

const MAX_MAIN_INPUTS = 2;
const randomField = () => bytesToBigIntLE(randomBytes(64)) % BLS12_381_R;

/**
 * Builds deposits, private sends and withdrawals as one join-split each (ADR-0022 D7): picks the notes, computes
 * the MOOR fees, encrypts every output (dummies too, so every transaction has the same shape), proves, and returns
 * the exact Pool.transact calldata.
 */
export class TransactionBuilder {
  /**
   * Nullifier -> ExtData.deadline of every note this builder has put in a transaction the scanner has not yet seen
   * spent. Without it, two transactions built before the next sync would pick the same notes and the second would
   * revert; after the deadline the pool refuses the first one, so its notes are free again.
   */
  private readonly pending: Map<bigint, bigint>;

  constructor(private readonly options: TransactionBuilderOptions) {
    const { keys, pool } = options;
    this.pending = new Map(options.holds ?? []);
    if (
      keys.chain.chainId !== pool.chain.chainId ||
      keys.chain.chainFamily !== pool.chain.chainFamily
    ) {
      throw new Error('the keys were derived for another chain than the pool');
    }
  }

  /**
   * Moves `amount` of `token` (zero address: native coin) from the sender's 0x address into the pool. `amount` is the
   * amount entered E: the sender pays all of it, the pool keeps the 0.15% MOOR fee depositFeeOf(E), and the new note
   * of this account holds E - fee.
   */
  async deposit(params: {
    token: Address;
    amount: bigint;
    memo?: Uint8Array;
  }): Promise<PreparedTransaction> {
    const token = getAddress(params.token);
    assertAmount(params.amount);
    const moorFee = depositFeeOf(params.amount);
    return this.build({
      kind: 'deposit',
      assetId: this.assetOf(token),
      mainInputs: [],
      mainOutputs: [this.toSelf(params.amount - moorFee, params.memo), this.toSelf(0n)],
      ext: {
        recipient: 0n,
        extAmount: params.amount,
        relayerFee: 0n,
        refund: 0n,
        moorFee,
        token: addressInt(token),
      },
    });
  }

  /**
   * Sends `amount` to a MOOR address; the recipient gets all of it (no MOOR fee on a send) and the change returns
   * to a fresh address of this account. ExtData names no token, so the transaction does not show the asset.
   */
  async send(params: {
    to: PaymentAddress | string;
    token: Address;
    amount: bigint;
    memo?: Uint8Array;
    relay?: FeeLaneTerms;
  }): Promise<PreparedTransaction> {
    const { to, amount, memo, ...rest } = params;
    return this.sendMany({ ...rest, payments: [{ to, amount, ...(memo ? { memo } : {}) }] });
  }

  /**
   * Pays up to PAYMENTS_PER_SEND MOOR addresses in one private send, each exactly its amount; the change returns to a
   * fresh address of this account. `followUpOf` marks the send as a follow-up of the swap at that position: the tag
   * goes in the change note's memo, which only this account reads (follow-up-memo.ts).
   */
  async sendMany(params: {
    payments: readonly Payment[];
    token: Address;
    relay?: FeeLaneTerms;
    followUpOf?: number;
  }): Promise<PreparedTransaction> {
    const { payments } = params;
    if (payments.length === 0 || payments.length > PAYMENTS_PER_SEND) {
      throw new RangeError(`a send pays 1 to ${PAYMENTS_PER_SEND} addresses`);
    }
    const planned = payments.map((p) => this.planPayment(p));
    const total = planned.reduce((t, p) => t + p.amount, 0n);
    assertAmount(total);
    const assetId = this.assetOf(getAddress(params.token));
    const inputs = this.selectNotes(assetId, total);
    const change = this.toSelf(
      sum(inputs) - total,
      params.followUpOf === undefined ? undefined : followUpMemo(params.followUpOf),
    );
    return this.build({
      kind: 'send',
      assetId,
      mainInputs: inputs,
      mainOutputs: [...planned.map(paymentOutput), change],
      ext: {
        recipient: 0n,
        extAmount: 0n,
        relayerFee: params.relay?.relayerFee ?? 0n,
        refund: 0n,
        moorFee: 0n,
        token: 0n,
      },
    });
  }

  /**
   * How a Private Swap would spend this account's notes and pay its recipients, without proving anything. Throws
   * InsufficientFundsError when the notes cannot cover the amount entered, FeeNoteError when a relayed swap has no
   * separate native-coin note for its fee lane, and RangeError for terms the pool or ADR-0030 refuses.
   */
  planSwap(params: SwapParams): SwapPlan {
    const terms = this.swapTerms(params);
    const assetIn = this.assetOf(terms.tokenIn);
    const covering = this.covering(assetIn, terms.amountEntered);
    const change = sum(covering.slice(0, MAX_MAIN_INPUTS)) - terms.amountEntered;
    const layout = layoutSwap(
      change > 0n || covering.length > MAX_MAIN_INPUTS,
      terms.recipients,
      terms.minOut,
    );
    if (params.relay !== undefined && params.relay.relayerFee > 0n) {
      // Every note that covers the amount stays out of the fee lane's reach, as swap() leaves its main inputs out.
      this.selectFeeNote(params.relay.relayerFee, covering);
    }
    return {
      ...planOf(covering),
      amountIn: terms.amountIn,
      swapFee: terms.swapFee,
      inProof: layout.inProof,
      followUps: layout.followUps,
      followUpSends: Math.ceil(layout.followUps.length / PAYMENTS_PER_SEND),
      ownOut: layout.ownOut,
      change: change > 0n ? change : 0n,
    };
  }

  /**
   * A Private Swap in one transaction (ADR-0030 P5): the proof spends notes of tokenIn worth the amount entered E, the
   * pool keeps the 0.20% swap fee f = swapFeeOf(E) and sends E - f through the router, and the output comes back as
   * notes. The proof's output-asset notes hold exactly minOut: the in-proof recipients and this account's own note;
   * whatever the router pays above minOut becomes the surplus note the pool makes on chain from this account's P.
   * Recipients that do not fit are returned in `swap.followUps`, to be paid by `payFollowUps` once the swap is seen.
   */
  async swap(params: SwapParams): Promise<PreparedTransaction> {
    const terms = this.swapTerms(params);
    const assetIn = this.assetOf(terms.tokenIn);
    const inputs = this.selectNotes(assetIn, terms.amountEntered);
    const change = sum(inputs) - terms.amountEntered;
    const layout = layoutSwap(change > 0n, terms.recipients, terms.minOut);
    const outputs: OutputPlan[] = [
      ...(change > 0n ? [this.toSelf(change)] : []),
      ...(layout.ownOut > 0n ? [{ ...this.toSelf(layout.ownOut), asset: 'out' as const }] : []),
      ...layout.inProof.map((p) => ({ ...paymentOutput(p), asset: 'out' as const })),
    ];
    return this.build({
      kind: 'swap',
      assetId: assetIn,
      mainInputs: inputs,
      // The selectors are private, so the slot order shows nothing on chain; shuffling it keeps a recipient, who
      // learns its own slot, from learning which other slots hold change or other recipients.
      mainOutputs: shuffle([
        ...outputs,
        ...Array.from({ length: MAIN_OUTPUTS - outputs.length }, () => this.toSelf(0n)),
      ]),
      ext: {
        recipient: 0n,
        extAmount: -terms.amountIn,
        relayerFee: params.relay?.relayerFee ?? 0n,
        refund: 0n,
        moorFee: terms.swapFee,
        token: addressInt(terms.tokenIn),
      },
      swap: {
        tokenIn: terms.tokenIn,
        tokenOut: terms.tokenOut,
        assetOut: this.assetOf(terms.tokenOut),
        amountEntered: terms.amountEntered,
        minOut: terms.minOut,
        path: terms.path,
        recipients: layout.inProof,
        followUps: layout.followUps,
      },
    });
  }

  /** Checks a swap's terms and derives the fee, amountIn and the router path. */
  private swapTerms(params: SwapParams) {
    assertAmount(params.amount);
    if (params.minOut <= 0n || params.minOut > MAX_VALUE) {
      throw new RangeError('minOut must be positive and below 2^128');
    }
    if ((params.relay as FeeLaneTerms | undefined)?.refund) {
      throw new RangeError('a swap pays no refund');
    }
    const tokenIn = getAddress(params.tokenIn);
    const tokenOut = getAddress(params.tokenOut);
    const routerIn = this.routerToken(tokenIn);
    const routerOut = this.routerToken(tokenOut);
    if (routerIn === routerOut) throw new RangeError('a swap needs two different tokens');
    const swapFee = swapFeeOf(params.amount);
    const amountIn = params.amount - swapFee;
    if (amountIn <= 0n) throw new RangeError('the amount does not cover the swap fee');
    const via = (params.route.via ?? []).map((t) => getAddress(t));
    const tokens = [routerIn, ...via, routerOut].map(addressInt);
    const { hops, fees } = params.route;
    if (!hops && !fees) throw new RangeError('a swap route needs its hops');
    const path = hops ? encodeSwapPath(tokens, hops) : encodeV3Path(tokens, fees!);
    return {
      tokenIn,
      tokenOut,
      amountEntered: params.amount,
      amountIn,
      swapFee,
      minOut: params.minOut,
      path,
      recipients: (params.recipients ?? []).map((p) => this.planPayment(p)),
    };
  }

  private routerToken(token: Address): Address {
    if (token !== zeroAddress) return token;
    const { wrappedNative } = this.options.pool;
    if (!wrappedNative)
      throw new Error('the pool context has no wrapped native coin for a native swap leg');
    return getAddress(wrappedNative);
  }

  private planPayment(payment: Payment): PlannedPayment {
    assertAmount(payment.amount);
    return {
      to: this.recipientAddress(payment.to),
      amount: payment.amount,
      ...(payment.memo ? { memo: payment.memo } : {}),
    };
  }

  private recipientAddress(to: PaymentAddress | string): PaymentAddress {
    const { chain } = this.options.pool;
    const address = typeof to === 'string' ? decodeAddress(to, chain) : to;
    // An address decoded without an expected chain (or built for another one) would commit a note here that only the
    // recipient's keys for that other chain could open: the payment would be stranded.
    if (
      address.chain.chainFamily !== chain.chainFamily ||
      address.chain.chainId !== chain.chainId
    ) {
      throw new Error(
        `the address is for chain ${address.chain.chainId}, not the pool's chain ${chain.chainId}`,
      );
    }
    return address;
  }

  /**
   * Withdraws to a 0x address. `amount` is the amount entered E: it leaves the notes, the MOOR fee is 0.15% of it
   * (ADR-0019 R1, rounded as ADR-0025) and the recipient receives the rest. Through a relayer, the fee lane pays the
   * relayer fee and refund from a separate native-coin note, outside E and with no MOOR fee (ADR-0033). With
   * `associationSet`, it spends only notes, the fee note included, whose label the set holds, and the proof shows it
   * (ADR-0034 C8); InsufficientFundsError or FeeNoteError when such notes do not cover the amount or the fee.
   */
  async withdraw(params: {
    recipient: Address;
    token: Address;
    amount: bigint;
    relay?: FeeLaneTerms;
    associationSet?: IncrementalMerkleTree;
  }): Promise<PreparedTransaction> {
    assertAmount(params.amount);
    if (!isAddress(params.recipient) || getAddress(params.recipient) === zeroAddress) {
      throw new Error('a withdrawal needs a nonzero 0x recipient');
    }
    const token = getAddress(params.token);
    const assetId = this.assetOf(token);
    const relayerFee = params.relay?.relayerFee ?? 0n;
    const refund = params.relay?.refund ?? 0n;
    const moorFee = moorFeeOf(params.amount);
    const paidOut = params.amount - moorFee;
    if (paidOut <= 0n) throw new RangeError('the amount does not cover the fees');
    const set = params.associationSet;
    if (set && set.depth !== ASSOC_TREE_DEPTH) {
      throw new RangeError(`an association set has depth ${ASSOC_TREE_DEPTH}`);
    }
    const inputs = this.selectNotes(assetId, params.amount, set);
    return this.build({
      kind: 'withdraw',
      assetId,
      mainInputs: inputs,
      mainOutputs: [this.toSelf(sum(inputs) - params.amount), this.toSelf(0n)],
      ext: {
        recipient: addressInt(params.recipient),
        extAmount: -paidOut,
        relayerFee,
        refund,
        moorFee,
        token: addressInt(token),
      },
      ...(set ? { associationSet: set } : {}),
    });
  }

  /**
   * How a send of `amount` would spend this account's notes. Throws InsufficientFundsError when they cannot cover it,
   * and FeeNoteError when a relayed send has no separate native-coin note for its fee lane.
   */
  planSend(params: { token: Address; amount: bigint; relay?: FeeLaneTerms }): SpendPlan {
    assertAmount(params.amount);
    const covering = this.covering(this.assetOf(getAddress(params.token)), params.amount);
    this.assertFeeNote(params.relay, covering);
    return planOf(covering);
  }

  /**
   * As planSend, for a withdrawal of the amount entered. The relayer fee and refund come from the fee lane, outside the
   * amount (ADR-0033), so a relayed withdrawal also needs a native-coin note apart from the covering notes.
   */
  planWithdraw(params: {
    token: Address;
    amount: bigint;
    relay?: FeeLaneTerms;
    associationSet?: IncrementalMerkleTree;
  }): SpendPlan {
    assertAmount(params.amount);
    const set = params.associationSet;
    const covering = this.covering(this.assetOf(getAddress(params.token)), params.amount, set);
    this.assertFeeNote(params.relay, covering, set);
    return planOf(covering);
  }

  /**
   * The next merge toward a payment of `amount` (the main-lane amount: for a withdrawal, as planWithdraw counts it):
   * the two smallest of the notes that cover it become one note at a fresh address of this account. No MOOR fee (it is
   * a send to self); through a relayer the fee lane pays `relay.relayerFee` as on any send. Submit it and sync the
   * scanner before the next step, since the merged note must be in the tree to be spent.
   */
  async merge(params: {
    token: Address;
    amount: bigint;
    relay?: FeeLaneTerms;
  }): Promise<PreparedTransaction> {
    assertAmount(params.amount);
    const assetId = this.assetOf(getAddress(params.token));
    const covering = this.covering(assetId, params.amount);
    if (covering.length <= MAX_MAIN_INPUTS) {
      throw new Error(`${covering.length} note(s) already cover the amount; nothing to merge`);
    }
    const inputs = covering.slice(-MAX_MAIN_INPUTS);
    return this.build({
      kind: 'merge',
      assetId,
      mainInputs: inputs,
      mainOutputs: [this.toSelf(sum(inputs)), this.toSelf(0n)],
      ext: {
        recipient: 0n,
        extAmount: 0n,
        relayerFee: params.relay?.relayerFee ?? 0n,
        refund: 0n,
        moorFee: 0n,
        token: 0n,
      },
    });
  }

  /**
   * A relayed transaction pays its fee lane from one native-coin note outside the notes covering the payment, as
   * build() does; every covering note is kept out, since merges may spend any of them first.
   */
  private assertFeeNote(
    relay: FeeLaneTerms | undefined,
    covering: readonly OwnedNote[],
    set?: IncrementalMerkleTree,
  ): void {
    const feeLaneOut = (relay?.relayerFee ?? 0n) + (relay?.refund ?? 0n);
    if (feeLaneOut > 0n) this.selectFeeNote(feeLaneOut, covering, set);
  }

  private assetOf(token: Address): bigint {
    return token === zeroAddress
      ? this.options.pool.feeAsset
      : tokenAssetId(this.options.pool.chain, token);
  }

  private toSelf(value: bigint, memo?: Uint8Array): OutputPlan {
    return { value, recipient: newPaymentAddress(this.options.keys), ...(memo ? { memo } : {}) };
  }

  /**
   * Largest-first, at most two notes (the circuit's main lane has two inputs). Every candidate is this account's,
   * which is the one-key rule (ADR-0024 C1: one ask and one nk per proof); a balance spread over more notes needs
   * merges first (planSend, merge).
   */
  private selectNotes(assetId: bigint, amount: bigint, set?: IncrementalMerkleTree): OwnedNote[] {
    const chosen = this.covering(assetId, amount, set);
    if (chosen.length > MAX_MAIN_INPUTS) {
      throw new InsufficientFundsError(
        `the balance covers ${amount} only across ${chosen.length} notes; merge them first`,
      );
    }
    return chosen;
  }

  /**
   * The fewest notes, largest first, whose sum covers `amount`, taken from one deposit label when any label alone
   * covers it, so the new notes keep that label (ADR-0034 C3); otherwise from every label, which mixes them. With an
   * association set, only notes whose label the set holds count, and they must share one label, since a mixed label
   * is in no set. InsufficientFundsError when the notes that count do not cover it.
   */
  private covering(assetId: bigint, amount: bigint, set?: IncrementalMerkleTree): OwnedNote[] {
    const { keys } = this.options;
    const candidates = this.spendable()
      .filter((n) => n.note.assetId === assetId)
      .filter((n) => !set || set.indexOf(n.note.label) >= 0)
      .filter(
        (n) => n.note.owner === diversifiedOwner(keys.ownerKey, diversifierToField(n.diversifier)),
      )
      .sort((a, b) => (a.note.value === b.note.value ? 0 : a.note.value > b.note.value ? -1 : 1));
    const byLabel = new Map<bigint, OwnedNote[]>();
    for (const note of candidates) {
      byLabel.set(note.note.label, [...(byLabel.get(note.note.label) ?? []), note]);
    }
    let best: OwnedNote[] | undefined;
    for (const group of byLabel.values()) {
      const chosen = largestFirst(group, amount);
      if (chosen && (!best || chosen.length < best.length)) best = chosen;
    }
    const chosen = best ?? (set ? undefined : largestFirst(candidates, amount));
    if (!chosen) {
      throw new InsufficientFundsError(
        set
          ? `notes from one deposit in this set do not cover ${amount}`
          : `insufficient shielded balance: ${sum(candidates)} available, ${amount} needed`,
      );
    }
    return chosen;
  }

  private spendOf(owned: OwnedNote): SpendInput {
    return {
      note: owned.note,
      diversifier: diversifierToField(owned.diversifier),
      position: owned.position,
    };
  }

  /** A zero-value input slot: random rho and position, so its nullifier (offset by 2^32) links to nothing. */
  private dummySpend(assetId: bigint): SpendInput {
    const diversifier = diversifierToField(randomBytes(DIVERSIFIER_BYTES));
    return {
      note: dummyNote(
        this.options.keys.spending,
        diversifier,
        assetId,
        randomField(),
        randomBytes(32),
      ),
      diversifier,
      position: Number(bytesToBigIntLE(randomBytes(4))),
    };
  }

  private async build(plan: Plan): Promise<PreparedTransaction> {
    const { keys, pool, scanner, prover } = this.options;
    const { relayerFee, refund } = plan.ext;
    // The fee lane pays the relayer fee and refund with no MOOR fee on them (ADR-0033 F1).
    const feeLaneOut = relayerFee + refund;

    let feeInput: SpendInput;
    let feeOutput: OutputPlan;
    let feeSpend: OwnedNote[] = [];
    if (feeLaneOut === 0n) {
      feeInput = this.dummySpend(pool.feeAsset);
      feeOutput = this.toSelf(0n);
    } else {
      const note = this.selectFeeNote(feeLaneOut, plan.mainInputs, plan.associationSet);
      feeSpend = [note];
      feeInput = this.spendOf(note);
      feeOutput = this.toSelf(note.note.value - feeLaneOut);
    }

    const mainInputs = [
      ...plan.mainInputs.map((n) => this.spendOf(n)),
      ...Array.from({ length: MAX_MAIN_INPUTS - plan.mainInputs.length }, () =>
        this.dummySpend(plan.assetId),
      ),
    ] as [SpendInput, SpendInput];
    const spends = [...mainInputs, feeInput];

    // rho is fixed by the nullifiers, and the ciphertexts (hashed into ExtData, hence into the proof) need rho, so the
    // nullifiers are computed first, exactly as buildJoinSplit will.
    const nullifiers = spends.map((s) =>
      spendNullifier(pool.domain, keys.spending.nk, s.note, BigInt(s.position)),
    ) as [bigint, bigint, bigint];
    // Four main outputs in every transaction (ADR-0030 P3); the slots a plan does not use carry zero-value notes.
    if (plan.mainOutputs.length > MAIN_OUTPUTS)
      throw new Error('too many outputs for one transaction');
    const mainOutputPlans = [
      ...plan.mainOutputs,
      ...Array.from({ length: MAIN_OUTPUTS - plan.mainOutputs.length }, () => this.toSelf(0n)),
    ];
    const outputPlans = [...mainOutputPlans, feeOutput];
    const assetOut = plan.swap?.assetOut ?? 0n;
    // The labels the circuit gives the outputs (ADR-0034 C3): computed here too, since each ciphertext carries its
    // note's label and the ciphertext hashes go into ExtData before the proof. A deposit's secret makes its label
    // impossible to recompute from public data.
    const depositSecret = randomField();
    const mainLabel = mainOutputLabel(
      // As in the circuit, only real (non-zero) inputs pass a label on.
      plan.mainInputs.filter((n) => n.note.value > 0n).map((n) => n.note.label),
      plan.ext.extAmount > 0n,
      depositLabel(pool.domain, nullifiers[0], depositSecret),
    );
    const outputs: Note[] = outputPlans.map((out, j) => ({
      value: out.value,
      assetId:
        j === FEE_OUTPUT_SLOT ? pool.feeAsset : out.asset === 'out' ? assetOut : plan.assetId,
      owner: out.recipient.ownerD,
      rho: outputRho(nullifiers, j),
      rseed: randomBytes(32),
      label: j === FEE_OUTPUT_SLOT ? feeInput.note.label : mainLabel,
    }));
    const ciphertexts = outputs.map((note, j) =>
      encryptNote({
        note,
        recipient: outputPlans[j]!.recipient,
        domain: pool.domain,
        ovk: keys.ovk,
        ...(outputPlans[j]!.memo ? { memo: outputPlans[j]!.memo } : {}),
      }),
    );

    const swap = plan.swap && this.surplus(plan.swap, nullifiers, mainLabel);

    const ext: ExtData = {
      ...plan.ext,
      relayer: 0n,
      deadline: this.now() + (this.options.validFor ?? 3600n),
      ciphertextHashes: ciphertexts.map(ciphertextHash) as unknown as ExtData['ciphertextHashes'],
      swapDataHash: swap ? swapDataHash(swap.data) : 0n,
    };
    const publicAmount = signedPublicAmount(ext);
    const mainNotes = outputs.slice(0, FEE_OUTPUT_SLOT);
    checkBalance(
      mainInputs.map((s) => s.note.value),
      publicAmount,
      mainNotes.filter((_, j) => mainOutputPlans[j]!.asset !== 'out').map((n) => n.value),
      'main lane',
    );
    const publicAmountOut = plan.swap?.minOut ?? 0n;
    checkBalance(
      [],
      publicAmountOut,
      mainNotes.filter((_, j) => mainOutputPlans[j]!.asset === 'out').map((n) => n.value),
      'output asset',
    );
    checkBalance([feeInput.note.value], -feeLaneOut, [outputs[FEE_OUTPUT_SLOT]!.value], 'fee lane');

    const witness = buildJoinSplit({
      domain: pool.domain,
      tree: scanner.tree,
      key: keys.spending,
      assetId: plan.assetId,
      assetOut,
      feeAsset: pool.feeAsset,
      mainInputs,
      feeInput,
      mainOutputs: mainNotes.map((note, j) => ({
        ...outputSpec(note),
        asset: mainOutputPlans[j]!.asset ?? 'in',
      })) as unknown as JoinSplitRequest['mainOutputs'],
      feeOutput: outputSpec(outputs[FEE_OUTPUT_SLOT]!),
      publicAmount,
      publicAsset: publicAmount === 0n ? 0n : plan.assetId,
      publicAmountOut,
      publicAssetOut: publicAmountOut === 0n ? 0n : assetOut,
      relayerFee,
      refund,
      extDataHash: extDataHash(ext),
      depositSecret,
      association: plan.associationSet && {
        tree: plan.associationSet,
        mainPosition: Math.max(plan.associationSet.indexOf(mainLabel), 0),
        feePosition: Math.max(plan.associationSet.indexOf(feeInput.note.label), 0),
      },
      surplus: swap?.owner,
    });
    witness.nullifiers.forEach((nf, i) => {
      if (nf !== nullifiers[i]) throw new Error('nullifier mismatch with the witness builder');
    });
    if (witness.mainLabel !== mainLabel || (swap && witness.surplusP !== swap.data.surplusP)) {
      throw new Error('label mismatch with the witness builder');
    }
    const assocRoot = witness.publicSignals[PUBLIC_INPUTS.indexOf('assocRoot')]!;

    const { proof, publicSignals } = await prover.prove(witness.input);
    if (publicSignals.join() !== witness.publicSignals.join()) {
      throw new Error('the prover returned other public signals than the witness');
    }
    const txnArg = {
      proof: encodeProof(proof),
      root: witness.publicSignals[0]!,
      nullifiers: witness.nullifiers,
      commitments: witness.commitments,
      assocRoot,
    };
    const extArg = {
      recipient: addressOf(ext.recipient),
      relayer: addressOf(ext.relayer),
      extAmount: ext.extAmount,
      relayerFee: ext.relayerFee,
      refund: ext.refund,
      moorFee: ext.moorFee,
      deadline: ext.deadline,
      token: addressOf(ext.token),
      ciphertextHashes: ext.ciphertextHashes.map(word) as unknown as [Hex, Hex, Hex, Hex, Hex],
      swapDataHash: word(ext.swapDataHash),
    };
    const ciphertextArgs = ciphertexts.map(toHex) as [Hex, Hex, Hex, Hex, Hex];
    const data = swap
      ? encodeFunctionData({
          abi: poolAbi,
          functionName: 'swap',
          args: [
            txnArg,
            extArg,
            {
              tokenOut: addressOf(swap.data.tokenOut),
              minOut: swap.data.minOut,
              path: toHex(swap.data.path),
              surplusP: swap.data.surplusP,
              surplusCiphertextHash: word(swap.data.surplusCiphertextHash),
            },
            ciphertextArgs,
            toHex(swap.surplusCiphertext),
          ],
        })
      : encodeFunctionData({
          abi: poolAbi,
          functionName: 'transact',
          args: [txnArg, extArg, ciphertextArgs],
        });

    for (const note of [...plan.mainInputs, ...feeSpend])
      this.pending.set(note.nullifier, ext.deadline);
    this.holdsChanged();

    const token = addressOf(ext.token);
    const isDeposit = plan.kind === 'deposit';
    return {
      kind: plan.kind,
      to: pool.address,
      data,
      value: isDeposit && token === zeroAddress ? ext.extAmount : 0n,
      ...(isDeposit && token !== zeroAddress ? { approval: { token, amount: ext.extAmount } } : {}),
      extData: ext,
      nullifiers: witness.nullifiers,
      commitments: witness.commitments,
      spends: [...plan.mainInputs, ...feeSpend],
      fees: { moorFee: ext.moorFee, relayerFee, refund },
      assocRoot,
      ...(plan.swap &&
        swap && {
          swap: {
            data: swap.data,
            surplusCiphertext: swap.surplusCiphertext,
            tokenIn: plan.swap.tokenIn,
            tokenOut: plan.swap.tokenOut,
            amountEntered: plan.swap.amountEntered,
            amountIn: -ext.extAmount,
            swapFee: ext.moorFee,
            minOut: plan.swap.minOut,
            recipients: plan.swap.recipients,
            followUps: plan.swap.followUps,
          },
        }),
    };
  }

  /**
   * The surplus note's owner part and ciphertext, made before the swap (proposal 5.2): rho_s is the rho of output
   * index 5, rcm_s comes from a fresh rseed, and P_s = H(note-owner; owner, rho_s, rcm_s, label) goes into SwapData,
   * with the main outputs' label. The circuit binds P_s to that rho_s and label (ADR-0034), and the pool finishes the
   * note with the surplus it measures.
   */
  private surplus(terms: SwapTerms, nullifiers: readonly [bigint, bigint, bigint], label: bigint) {
    const { keys, pool } = this.options;
    const recipient = newPaymentAddress(keys);
    const rho = outputRho(nullifiers, SURPLUS_OUTPUT_INDEX);
    const rseed = randomBytes(32);
    const surplusCiphertext = encryptSurplusNote({
      note: { assetId: terms.assetOut, owner: recipient.ownerD, rho, rseed, label },
      recipient,
      domain: pool.domain,
      ovk: keys.ovk,
    });
    const data: SwapData = {
      tokenOut: addressInt(terms.tokenOut),
      minOut: terms.minOut,
      path: terms.path,
      surplusP: noteOwnerCommitment(recipient.ownerD, rho, noteRcm(rseed, rho), label),
      surplusCiphertextHash: ciphertextHash(surplusCiphertext),
    };
    return { data, surplusCiphertext, owner: { owner: recipient.ownerD, rseed } };
  }

  /** Frees the notes of a transaction that was never submitted, or whose submission failed. */
  release(tx: PreparedTransaction): void {
    for (const note of tx.spends) this.pending.delete(note.nullifier);
    this.holdsChanged();
  }

  /** Nullifier -> deadline of every note held by a transaction still waiting to be seen spent or to expire. */
  get holds(): Holds {
    return new Map(this.pending);
  }

  /** The scanner's unspent notes minus those held by a transaction still waiting to be seen or to expire. */
  private spendable(): OwnedNote[] {
    const now = this.now();
    const unspent = new Set(this.options.scanner.notes().map((n) => n.nullifier));
    let changed = false;
    for (const [nf, deadline] of this.pending) {
      // Spent notes no longer need holding: the scanner already leaves them out.
      if (deadline < now || !unspent.has(nf)) {
        this.pending.delete(nf);
        changed = true;
      }
    }
    if (changed) this.holdsChanged();
    return this.options.scanner.notes().filter((n) => !this.pending.has(n.nullifier));
  }

  private holdsChanged(): void {
    this.options.onHoldsChange?.(this.holds);
  }

  private now(): bigint {
    return this.options.now?.() ?? BigInt(Math.floor(Date.now() / 1000));
  }

  /**
   * One native note for the fee lane, not already a main-lane input; the smallest that covers it. With an association
   * set, only a note whose label the set holds, since the proof checks the fee lane's label too.
   */
  private selectFeeNote(
    amount: bigint,
    used: readonly OwnedNote[],
    set?: IncrementalMerkleTree,
  ): OwnedNote {
    const fit = this.spendable()
      .filter(
        (n) =>
          n.note.assetId === this.options.pool.feeAsset &&
          !used.includes(n) &&
          n.note.value >= amount &&
          (!set || set.indexOf(n.note.label) >= 0),
      )
      .sort((a, b) => (a.note.value === b.note.value ? 0 : a.note.value < b.note.value ? -1 : 1));
    if (fit[0] === undefined) {
      throw new FeeNoteError(
        set
          ? `no single native-coin note from a deposit in this set covers the fee lane's ${amount} wei`
          : `no single native-coin note covers the fee lane's ${amount} wei`,
      );
    }
    return fit[0];
  }
}

/** The fewest of `notes` (already largest first) whose sum covers `amount`, or undefined if all of them do not. */
function largestFirst(notes: readonly OwnedNote[], amount: bigint): OwnedNote[] | undefined {
  const chosen: OwnedNote[] = [];
  for (const note of notes) {
    if (sum(chosen) >= amount) break;
    chosen.push(note);
  }
  return sum(chosen) >= amount ? chosen : undefined;
}

function planOf(covering: readonly OwnedNote[]): SpendPlan {
  return {
    notes: covering.length,
    merges: Math.max(0, covering.length - MAX_MAIN_INPUTS),
    mixesLabels: mixesLabels(covering),
  };
}

/** Whether spending these notes together merges more than one deposit label. */
function mixesLabels(notes: readonly OwnedNote[]): boolean {
  return new Set(notes.map((n) => n.note.label)).size > 1;
}

/**
 * Option A slots (proposal 5.3, ADR-0030 P3 and P4). Four main outputs: the input-asset change, if any, takes one;
 * the rest may hold output-asset notes. This account always keeps its own output-asset note in the proof, holding
 * minOut minus the in-proof recipients, except when that is zero and two or more recipients are paid, so no single
 * in-proof note's value equals the public minOut. Recipients that do not fit are paid by follow-up sends from that own
 * note, in the order entered.
 */
function layoutSwap(hasChange: boolean, recipients: readonly PlannedPayment[], minOut: bigint) {
  const total = recipients.reduce((t, p) => t + p.amount, 0n);
  if (total > minOut) {
    throw new RangeError(`the recipients get ${total} in all, more than minOut (${minOut})`);
  }
  if (recipients.length === 1 && total === minOut) {
    // Its amount would equal the public minOut. Lower it, or add another recipient.
    throw new RangeError(
      'a single recipient cannot receive all of minOut: its amount would be public',
    );
  }
  const outSlots = MAIN_OUTPUTS - (hasChange ? 1 : 0);
  const needsOwn = total < minOut || recipients.length < 2;
  const fitsAll = recipients.length + (needsOwn ? 1 : 0) <= outSlots;
  const inProof = fitsAll ? recipients : recipients.slice(0, outSlots - 1);
  const followUps = fitsAll ? [] : recipients.slice(outSlots - 1);
  const ownOut = minOut - inProof.reduce((t, p) => t + p.amount, 0n);
  return { inProof, followUps, ownOut };
}

function paymentOutput(payment: PlannedPayment): OutputPlan {
  return {
    value: payment.amount,
    recipient: payment.to,
    ...(payment.memo ? { memo: payment.memo } : {}),
  };
}

/** Fisher-Yates over 32-bit draws; with at most four slots the modulo bias is below 2^-29. */
function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Number(bytesToBigIntLE(randomBytes(4)) % BigInt(i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function outputSpec(note: Note) {
  return { value: note.value, owner: note.owner, rseed: note.rseed };
}

function sum(notes: readonly OwnedNote[]): bigint {
  return notes.reduce((total, n) => total + n.note.value, 0n);
}

function checkBalance(
  inputs: bigint[],
  publicAmount: bigint,
  outputs: bigint[],
  lane: string,
): void {
  const total = inputs.reduce((a, b) => a + b, 0n) + publicAmount;
  if (
    total !== outputs.reduce((a, b) => a + b, 0n) ||
    outputs.some((v) => v < 0n || !isFieldElement(v))
  ) {
    throw new Error(`the ${lane} does not balance`);
  }
}

function assertAmount(amount: bigint): void {
  if (amount <= 0n || amount >= 1n << 128n)
    throw new RangeError('the amount must be positive and below 2^128');
}

function addressInt(address: Address): bigint {
  return BigInt(getAddress(address));
}

function addressOf(value: bigint): Address {
  return getAddress(`0x${value.toString(16).padStart(40, '0')}`);
}

function word(value: bigint): Hex {
  return `0x${value.toString(16).padStart(64, '0')}`;
}
