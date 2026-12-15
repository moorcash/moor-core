import { assertFieldElement } from './field';
import { publicAmountField } from './ext-data';
import { TREE_DEPTH, zeroHashes } from './merkle';
import type { IncrementalMerkleTree } from './merkle';
import {
  depositLabel,
  diversifiedOwner,
  mainOutputLabel,
  noteCommitment,
  noteOwnerCommitment,
  noteRcm,
  outputRho,
  ownerKey,
  spendNullifier,
} from './note';
import type { Note, SpendingKey } from './note';

/** Per-note slots of the circuit: main inputs 0 and 1, the fee-lane input 2; main outputs 0 to 3, fee-lane output 4. */
export const FEE_INPUT_SLOT = 2;
export const MAIN_OUTPUTS = 4;
export const FEE_OUTPUT_SLOT = 4;
/** Depth of the association tree whose leaves are deposit labels (ADR-0034 C9). */
export const ASSOC_TREE_DEPTH = 24;
/** Index of a swap's surplus note in the rho sequence: the next one after the proof's five outputs. */
const SURPLUS_RHO_INDEX = 5;

/**
 * Names of the circuit's public inputs in their order in the proof, which is the order of the verifier's
 * public-signal array. Provisional: ADR-0030 leaves the order to be recorded when the circuit is frozen.
 */
export const PUBLIC_INPUTS = [
  'root',
  'nullifier[0]',
  'nullifier[1]',
  'nullifier[2]',
  'commitment[0]',
  'commitment[1]',
  'commitment[2]',
  'commitment[3]',
  'commitment[4]',
  'publicAmount',
  'publicAsset',
  'publicAmountOut',
  'publicAssetOut',
  'relayerFee',
  'refund',
  'feeAsset',
  'extDataHash',
  'domain',
  'assocRoot',
  'surplusP',
] as const;

export interface SpendInput {
  note: Note;
  /** The diversifier of the address the note was sent to, so the circuit can recompute owner_d. */
  diversifier: bigint;
  /** Leaf index. A zero-value dummy may use any index; its path is not checked. */
  position: number;
}

export interface OutputSpec {
  value: bigint;
  /** owner_d of the recipient's address. */
  owner: bigint;
  rseed: Uint8Array;
}

export interface MainOutputSpec extends OutputSpec {
  /**
   * 'in' (the default) makes a note in the main lane's input asset, 'out' a note in `assetOut`, the output asset
   * of a swap. The choice is a private selector bit in the circuit.
   */
  asset?: 'in' | 'out';
}

/** A proof against an association set: its tree and the leaf positions of the main and fee-lane labels. */
export interface AssociationProof {
  tree: IncrementalMerkleTree;
  /** Position of the main label; ignored when no main input is real. */
  mainPosition: number;
  /** Position of the fee-lane input's label; ignored when the fee input is a dummy. */
  feePosition: number;
}

/** A swap's surplus note, which the Pool finishes from P once it knows the surplus. */
export interface SurplusSpec {
  owner: bigint;
  rseed: Uint8Array;
}

type Four<T> = readonly [T, T, T, T];

export interface JoinSplitRequest {
  domain: bigint;
  tree: IncrementalMerkleTree;
  key: SpendingKey;
  /** The main lane's input asset: both main inputs, and every main output marked 'in', are of this asset. */
  assetId: bigint;
  /** A swap's output asset, for the main outputs marked 'out'. Defaults to 0; any value works when nothing is out. */
  assetOut?: bigint;
  /** The chain's native coin; both fee-lane notes are of this asset. */
  feeAsset: bigint;
  mainInputs: readonly [SpendInput, SpendInput];
  feeInput: SpendInput;
  mainOutputs: Four<MainOutputSpec>;
  feeOutput: OutputSpec;
  /** Signed, in the input asset: + deposit, - withdrawal or swap input, 0 for a send inside the pool. */
  publicAmount: bigint;
  /** The asset the public amount moves; ignored by the circuit when the public amount is 0. */
  publicAsset: bigint;
  /** The total of the main outputs marked 'out': a swap's minimum output, 0 (the default) for every other action. */
  publicAmountOut?: bigint;
  /** The asset of publicAmountOut; ignored by the circuit when publicAmountOut is 0. Defaults to 0. */
  publicAssetOut?: bigint;
  relayerFee: bigint;
  refund: bigint;
  extDataHash: bigint;
  /** The depositor's secret in a deposit label. Defaults to 0; only a deposit's label uses it. */
  depositSecret?: bigint | undefined;
  /** Omit for root 0, no association proof. */
  association?: AssociationProof | undefined;
  /** A swap's surplus note. Omit outside a swap, where P is not bound and the public surplusP is 0. */
  surplus?: SurplusSpec | undefined;
}

export type CircuitInput = Record<string, bigint | bigint[] | bigint[][]>;

type Five<T> = [T, T, T, T, T];

export interface JoinSplitWitness {
  input: CircuitInput;
  /** The public signals the verifier expects, in PUBLIC_INPUTS order. */
  publicSignals: bigint[];
  nullifiers: [bigint, bigint, bigint];
  /** The created notes (main outputs 0 to 3, then the fee output), with their rho, asset and label filled in. */
  outputs: Five<Note>;
  commitments: Five<bigint>;
  /** The label of the main outputs and of the surplus note. */
  mainLabel: bigint;
  /** P of the surplus note, 0 outside a swap. */
  surplusP: bigint;
}

function pathFor(tree: IncrementalMerkleTree, position: number) {
  if (!Number.isInteger(position) || position < 0 || position >= 2 ** tree.depth) {
    throw new RangeError(`position must be an integer below 2^${tree.depth}`);
  }
  if (position < tree.size) return tree.path(position);
  // A dummy outside the filled part of the tree: the circuit only needs boolean bits that encode its position.
  return {
    pathElements: tree.zeros.slice(0, tree.depth),
    pathIndices: Array.from({ length: tree.depth }, (_, h) => (position >> h) & 1),
  };
}

/**
 * Translates notes, the tree and the amounts into the circuit's input. It computes what the circuit computes
 * (nullifiers, rho, output commitments) but checks nothing the circuit checks: an input that breaks a rule gives a
 * witness the circuit rejects, which is what the negative tests rely on.
 */
export function buildJoinSplit(request: JoinSplitRequest): JoinSplitWitness {
  const { domain, tree, key } = request;
  if (tree.depth !== TREE_DEPTH)
    throw new RangeError(`the circuit takes a depth-${TREE_DEPTH} tree`);
  const assetOut = request.assetOut ?? 0n;
  const spends = [...request.mainInputs, request.feeInput];
  const paths = spends.map((s) => pathFor(tree, s.position));
  const nullifiers = spends.map((s) =>
    spendNullifier(domain, key.nk, s.note, BigInt(s.position)),
  ) as [bigint, bigint, bigint];

  const realMainLabels = request.mainInputs
    .filter((s) => s.note.value !== 0n)
    .map((s) => s.note.label);
  const depositSecret = assertFieldElement(request.depositSecret ?? 0n, 'depositSecret');
  const mainLabel = mainOutputLabel(
    realMainLabels,
    request.publicAmount > 0n,
    depositLabel(domain, nullifiers[0], depositSecret),
  );

  const association = request.association;
  if (association && association.tree.depth !== ASSOC_TREE_DEPTH) {
    throw new RangeError(`the association tree must have depth ${ASSOC_TREE_DEPTH}`);
  }
  const emptyAssocPath = {
    pathElements: zeroHashes(ASSOC_TREE_DEPTH).slice(0, ASSOC_TREE_DEPTH),
    pathIndices: Array.from({ length: ASSOC_TREE_DEPTH }, () => 0),
  };
  const assocPaths = [
    association ? pathFor(association.tree, association.mainPosition) : emptyAssocPath,
    association ? pathFor(association.tree, association.feePosition) : emptyAssocPath,
  ];

  let surplusOwner = 0n;
  let surplusRcm = 0n;
  let surplusP = 0n;
  if (request.surplus) {
    const rho = outputRho(nullifiers, SURPLUS_RHO_INDEX);
    surplusOwner = request.surplus.owner;
    surplusRcm = noteRcm(request.surplus.rseed, rho);
    surplusP = noteOwnerCommitment(surplusOwner, rho, surplusRcm, mainLabel);
  }

  const selectors = request.mainOutputs.map((spec) => ((spec.asset ?? 'in') === 'out' ? 1n : 0n));
  const specs = [...request.mainOutputs, request.feeOutput];
  const outputs = specs.map((spec, j) => ({
    value: spec.value,
    assetId:
      j === FEE_OUTPUT_SLOT ? request.feeAsset : selectors[j] === 1n ? assetOut : request.assetId,
    owner: spec.owner,
    rho: outputRho(nullifiers, j),
    rseed: spec.rseed,
    label: j === FEE_OUTPUT_SLOT ? request.feeInput.note.label : mainLabel,
  })) as Five<Note>;
  const commitments = outputs.map((note) => noteCommitment(domain, note)) as Five<bigint>;

  const input: CircuitInput = {
    root: tree.root,
    nullifier: nullifiers,
    commitment: commitments,
    publicAmount: publicAmountField(request.publicAmount),
    publicAsset: assertFieldElement(request.publicAsset, 'publicAsset'),
    publicAmountOut: assertFieldElement(request.publicAmountOut ?? 0n, 'publicAmountOut'),
    publicAssetOut: assertFieldElement(request.publicAssetOut ?? 0n, 'publicAssetOut'),
    relayerFee: assertFieldElement(request.relayerFee, 'relayerFee'),
    refund: assertFieldElement(request.refund, 'refund'),
    feeAsset: assertFieldElement(request.feeAsset, 'feeAsset'),
    extDataHash: assertFieldElement(request.extDataHash, 'extDataHash'),
    domain: assertFieldElement(domain, 'domain'),
    assocRoot: association ? association.tree.root : 0n,
    surplusP,
    ask: key.ask,
    nk: key.nk,
    assetId: request.assetId,
    assetOut: assertFieldElement(assetOut, 'assetOut'),
    publicAmountNegative: request.publicAmount < 0n ? 1n : 0n,
    inValue: spends.map((s) => s.note.value),
    inRho: spends.map((s) => s.note.rho),
    inRcm: spends.map((s) => noteRcm(s.note.rseed, s.note.rho)),
    inLabel: spends.map((s) => assertFieldElement(s.note.label, 'label')),
    inDiversifier: spends.map((s) => s.diversifier),
    inPathElements: paths.map((p) => [...p.pathElements]),
    inPathIndices: paths.map((p) => p.pathIndices.map(BigInt)),
    outValue: outputs.map((n) => n.value),
    outOwner: outputs.map((n) => n.owner),
    outRcm: outputs.map((n) => noteRcm(n.rseed, n.rho)),
    outSelector: selectors,
    depositSecret,
    assocPathElements: assocPaths.map((p) => [...p.pathElements]),
    assocPathIndices: assocPaths.map((p) => p.pathIndices.map(BigInt)),
    surplusOwner,
    surplusRcm,
  };
  return {
    input,
    publicSignals: publicSignalsOf(input),
    nullifiers,
    outputs,
    commitments,
    mainLabel,
    surplusP,
  };
}

/** The public signals of a circuit input, in PUBLIC_INPUTS order. */
export function publicSignalsOf(input: CircuitInput): bigint[] {
  return PUBLIC_INPUTS.map((name) => {
    const [, base, index] = /^(\w+)(?:\[(\d)\])?$/.exec(name)!;
    const value = input[base!];
    return (index === undefined ? value : (value as bigint[])[Number(index)]) as bigint;
  });
}

/** A zero-value note owned by `key` at diversifier `diversifier`, for an unused input slot. */
export function dummyNote(
  key: SpendingKey,
  diversifier: bigint,
  assetId: bigint,
  rho: bigint,
  rseed: Uint8Array,
): Note {
  return {
    value: 0n,
    assetId,
    owner: diversifiedOwner(ownerKey(key), diversifier),
    rho,
    rseed,
    label: 0n,
  };
}
