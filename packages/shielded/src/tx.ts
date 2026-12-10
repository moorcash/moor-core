import {
  BLS12_381_R,
  DIVERSIFIER_BYTES,
  FEE_SLOT,
  assetIdOf,
  buildJoinSplit,
  diversifiedOwner,
  diversifierToField,
  dummyNote,
  extDataHash,
  feeLaneMoorFeeFor,
  isFieldElement,
  moorFeeOf,
  outputRho,
  signedPublicAmount,
  spendNullifier,
  bytesToBigIntLE,
} from '@moor/circuits';
import type { ExtData, Note, SpendInput } from '@moor/circuits';
import { poolAbi } from '@moor/contracts';
import { randomBytes } from '@noble/hashes/utils';
import { encodeFunctionData, getAddress, hexToBytes, isAddress, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';

import { decodeAddress } from './address';
import { toHex } from './bytes';
import type { ChainRef } from './chain';
import { ciphertextHash, encryptNote } from './encryption';
import { newPaymentAddress } from './keys';
import type { PaymentAddress, ShieldedKeys } from './keys';
import { encodeProof } from './proof';
import type { Prover } from './proof';
import type { Scanner } from './scanner';
import type { Holds, OwnedNote } from './store';

/** The immutable facts of one pool deployment that every transaction binds (`readPoolContext` in rpc.ts). */
export interface PoolContext {
  address: Address;
  chain: ChainRef;
  domain: bigint;
  /** asset_id of the native coin, the fee lane's asset. */
  feeAsset: bigint;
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

export interface PreparedTransaction {
  /** A merge is a send to this account's own new address: on chain it looks like any private send. */
  kind: 'deposit' | 'send' | 'withdraw' | 'merge';
  /** Pool.transact call: send `data` to `to` with `value` wei. */
  to: Address;
  data: Hex;
  value: bigint;
  /** A token deposit pulls from the sender, so the token's vault needs this allowance first. */
  approval?: { token: Address; amount: bigint };
  extData: ExtData;
  nullifiers: readonly [bigint, bigint, bigint];
  commitments: readonly [bigint, bigint, bigint];
  /** The notes this transaction spends; they show as spent once the scanner sees the nullifiers. */
  spends: readonly OwnedNote[];
  /** MOOR fee in the main lane's asset (withdrawals) and in native coin on the fee lane. */
  fees: { moorFee: bigint; feeLaneMoorFee: bigint; relayerFee: bigint; refund: bigint };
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
 * How a send or withdrawal would spend this account's notes. A join-split has two main inputs, so a payment that needs
 * more notes first runs `merges` merge transactions (`TransactionBuilder.merge`), each joining two notes into one.
 * Every merge is a full transaction: proved, submitted, and seen by the scanner before the next step.
 */
export interface SpendPlan {
  /** Notes that together cover the amount, largest first. */
  notes: number;
  /** Merge transactions needed before the payment; zero when two notes or fewer cover it. */
  merges: number;
}

interface OutputPlan {
  value: bigint;
  recipient: PaymentAddress;
  memo?: Uint8Array;
}

interface Plan {
  kind: PreparedTransaction['kind'];
  assetId: bigint;
  mainInputs: OwnedNote[];
  mainOutputs: [OutputPlan, OutputPlan];
  ext: Omit<ExtData, 'relayer' | 'deadline' | 'ciphertextHashes' | 'feeLaneMoorFee'>;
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

  /** Moves `amount` of `token` (zero address: native coin) from the sender's 0x address into a note of this account. */
  async deposit(params: {
    token: Address;
    amount: bigint;
    memo?: Uint8Array;
  }): Promise<PreparedTransaction> {
    const token = getAddress(params.token);
    assertAmount(params.amount);
    return this.build({
      kind: 'deposit',
      assetId: this.assetOf(token),
      mainInputs: [],
      mainOutputs: [this.toSelf(params.amount, params.memo), this.toSelf(0n)],
      ext: {
        recipient: 0n,
        extAmount: params.amount,
        relayerFee: 0n,
        refund: 0n,
        moorFee: 0n,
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
    assertAmount(params.amount);
    const { chain } = this.options.pool;
    const to = typeof params.to === 'string' ? decodeAddress(params.to, chain) : params.to;
    // An address decoded without an expected chain (or built for another one) would commit a note here that only the
    // recipient's keys for that other chain could open: the payment would be stranded.
    if (to.chain.chainFamily !== chain.chainFamily || to.chain.chainId !== chain.chainId) {
      throw new Error(
        `the address is for chain ${to.chain.chainId}, not the pool's chain ${chain.chainId}`,
      );
    }
    const assetId = this.assetOf(getAddress(params.token));
    const inputs = this.selectNotes(assetId, params.amount);
    const change = sum(inputs) - params.amount;
    return this.build({
      kind: 'send',
      assetId,
      mainInputs: inputs,
      mainOutputs: [
        { value: params.amount, recipient: to, ...(params.memo ? { memo: params.memo } : {}) },
        this.toSelf(change),
      ],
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
   * Withdraws to a 0x address. `amount` is the amount entered E: it leaves the notes, the MOOR fee is 0.10% of it
   * (ADR-0019 R1, rounded as ADR-0025) and the recipient receives the rest. For a native-coin withdrawal through a
   * relayer, E also covers the relayer fee and refund, which the fee lane pays in the same coin.
   */
  async withdraw(params: {
    recipient: Address;
    token: Address;
    amount: bigint;
    relay?: FeeLaneTerms;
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
    const leavingNotes = withdrawalFromNotes(token, params.amount, params.relay);
    const paidOut = leavingNotes - moorFee;
    if (paidOut <= 0n) throw new RangeError('the amount does not cover the fees');
    const inputs = this.selectNotes(assetId, leavingNotes);
    return this.build({
      kind: 'withdraw',
      assetId,
      mainInputs: inputs,
      mainOutputs: [this.toSelf(sum(inputs) - leavingNotes), this.toSelf(0n)],
      ext: {
        recipient: addressInt(params.recipient),
        extAmount: -paidOut,
        relayerFee,
        refund,
        moorFee,
        token: addressInt(token),
      },
    });
  }

  /** How a send of `amount` would spend this account's notes; throws InsufficientFundsError when they cannot cover it. */
  planSend(params: { token: Address; amount: bigint }): SpendPlan {
    assertAmount(params.amount);
    return this.plan(this.assetOf(getAddress(params.token)), params.amount);
  }

  /** As planSend, for a withdrawal of the amount entered (a native-coin one through a relayer leaves its fee aside). */
  planWithdraw(params: { token: Address; amount: bigint; relay?: FeeLaneTerms }): SpendPlan {
    assertAmount(params.amount);
    const token = getAddress(params.token);
    return this.plan(this.assetOf(token), withdrawalFromNotes(token, params.amount, params.relay));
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

  private plan(assetId: bigint, amount: bigint): SpendPlan {
    const notes = this.covering(assetId, amount).length;
    return { notes, merges: Math.max(0, notes - MAX_MAIN_INPUTS) };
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
  private selectNotes(assetId: bigint, amount: bigint): OwnedNote[] {
    const chosen = this.covering(assetId, amount);
    if (chosen.length > MAX_MAIN_INPUTS) {
      throw new InsufficientFundsError(
        `the balance covers ${amount} only across ${chosen.length} notes; merge them first`,
      );
    }
    return chosen;
  }

  /** The fewest notes, largest first, whose sum covers `amount`; InsufficientFundsError when all of them do not. */
  private covering(assetId: bigint, amount: bigint): OwnedNote[] {
    const { keys } = this.options;
    const candidates = this.spendable()
      .filter((n) => n.note.assetId === assetId)
      .filter(
        (n) => n.note.owner === diversifiedOwner(keys.ownerKey, diversifierToField(n.diversifier)),
      )
      .sort((a, b) => (a.note.value === b.note.value ? 0 : a.note.value > b.note.value ? -1 : 1));
    const chosen: OwnedNote[] = [];
    for (const note of candidates) {
      if (sum(chosen) >= amount) break;
      chosen.push(note);
    }
    if (sum(chosen) < amount) {
      throw new InsufficientFundsError(
        `insufficient shielded balance: ${sum(candidates)} available, ${amount} needed`,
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
    const feeLaneMoorFee = feeLaneMoorFeeFor(plan.ext);
    const feeLaneOut = relayerFee + refund + feeLaneMoorFee;

    let feeInput: SpendInput;
    let feeOutput: OutputPlan;
    let feeSpend: OwnedNote[] = [];
    if (feeLaneOut === 0n) {
      feeInput = this.dummySpend(pool.feeAsset);
      feeOutput = this.toSelf(0n);
    } else {
      const note = this.selectFeeNote(feeLaneOut, plan.mainInputs);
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
    const outputPlans = [...plan.mainOutputs, feeOutput];
    const outputs: Note[] = outputPlans.map((out, j) => ({
      value: out.value,
      assetId: j === FEE_SLOT ? pool.feeAsset : plan.assetId,
      owner: out.recipient.ownerD,
      rho: outputRho(nullifiers, j),
      rseed: randomBytes(32),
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

    const ext: ExtData = {
      ...plan.ext,
      relayer: 0n,
      feeLaneMoorFee,
      deadline: this.now() + (this.options.validFor ?? 3600n),
      ciphertextHashes: ciphertexts.map(ciphertextHash) as [bigint, bigint, bigint],
    };
    const publicAmount = signedPublicAmount(ext);
    checkBalance(
      mainInputs.map((s) => s.note.value),
      publicAmount,
      outputs.slice(0, FEE_SLOT).map((n) => n.value),
      'main lane',
    );
    checkBalance([feeInput.note.value], -feeLaneOut, [outputs[FEE_SLOT]!.value], 'fee lane');

    const witness = buildJoinSplit({
      domain: pool.domain,
      tree: scanner.tree,
      key: keys.spending,
      assetId: plan.assetId,
      feeAsset: pool.feeAsset,
      mainInputs,
      feeInput,
      mainOutputs: [outputSpec(outputs[0]!), outputSpec(outputs[1]!)],
      feeOutput: outputSpec(outputs[FEE_SLOT]!),
      publicAmount,
      publicAsset: publicAmount === 0n ? 0n : plan.assetId,
      relayerFee,
      refund,
      feeLaneMoorFee,
      extDataHash: extDataHash(ext),
    });
    witness.nullifiers.forEach((nf, i) => {
      if (nf !== nullifiers[i]) throw new Error('nullifier mismatch with the witness builder');
    });

    const { proof, publicSignals } = await prover.prove(witness.input);
    if (publicSignals.join() !== witness.publicSignals.join()) {
      throw new Error('the prover returned other public signals than the witness');
    }
    const data = encodeFunctionData({
      abi: poolAbi,
      functionName: 'transact',
      args: [
        {
          proof: encodeProof(proof),
          root: witness.publicSignals[0]!,
          nullifiers: witness.nullifiers,
          commitments: witness.commitments,
        },
        {
          recipient: addressOf(ext.recipient),
          relayer: addressOf(ext.relayer),
          extAmount: ext.extAmount,
          relayerFee: ext.relayerFee,
          refund: ext.refund,
          moorFee: ext.moorFee,
          feeLaneMoorFee: ext.feeLaneMoorFee,
          deadline: ext.deadline,
          token: addressOf(ext.token),
          ciphertextHashes: ext.ciphertextHashes.map(word) as [Hex, Hex, Hex],
        },
        ciphertexts.map(toHex) as [Hex, Hex, Hex],
      ],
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
      fees: { moorFee: ext.moorFee, feeLaneMoorFee, relayerFee, refund },
    };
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

  /** One native note for the fee lane, not already a main-lane input; the smallest that covers it. */
  private selectFeeNote(amount: bigint, used: readonly OwnedNote[]): OwnedNote {
    const fit = this.spendable()
      .filter(
        (n) =>
          n.note.assetId === this.options.pool.feeAsset &&
          !used.includes(n) &&
          n.note.value >= amount,
      )
      .sort((a, b) => (a.note.value === b.note.value ? 0 : a.note.value < b.note.value ? -1 : 1));
    if (fit[0] === undefined) {
      throw new InsufficientFundsError(
        `no single native-coin note covers the fee lane's ${amount} wei`,
      );
    }
    return fit[0];
  }
}

/** The part of a withdrawal that leaves the main lane's notes: a native-coin one pays the relayer from its fee lane. */
function withdrawalFromNotes(token: Address, amount: bigint, relay?: FeeLaneTerms): bigint {
  const fromFeeLane =
    getAddress(token) === zeroAddress ? (relay?.relayerFee ?? 0n) + (relay?.refund ?? 0n) : 0n;
  return amount - fromFeeLane;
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
