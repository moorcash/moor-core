import { assertFieldElement } from './field';
import { publicAmountField } from './ext-data';
import { TREE_DEPTH } from './merkle';
import type { IncrementalMerkleTree } from './merkle';
import {
  diversifiedOwner,
  noteCommitment,
  noteRcm,
  outputRho,
  ownerKey,
  spendNullifier,
} from './note';
import type { Note, SpendingKey } from './note';

/** Slot of the fee lane in every per-note array of the circuit; slots 0 and 1 are the main lane. */
export const FEE_SLOT = 2;

/**
 * Names of the circuit's public inputs in their order in the proof, which is the order of the verifier's
 * public-signal array.
 */
export const PUBLIC_INPUTS = [
  'root',
  'nullifier[0]',
  'nullifier[1]',
  'nullifier[2]',
  'commitment[0]',
  'commitment[1]',
  'commitment[2]',
  'publicAmount',
  'publicAsset',
  'relayerFee',
  'refund',
  'feeLaneMoorFee',
  'feeAsset',
  'extDataHash',
  'domain',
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

export interface JoinSplitRequest {
  domain: bigint;
  tree: IncrementalMerkleTree;
  key: SpendingKey;
  /** The main lane's asset; every main-lane note is of this asset. */
  assetId: bigint;
  /** The chain's native coin; both fee-lane notes are of this asset. */
  feeAsset: bigint;
  mainInputs: readonly [SpendInput, SpendInput];
  feeInput: SpendInput;
  mainOutputs: readonly [OutputSpec, OutputSpec];
  feeOutput: OutputSpec;
  /** Signed: + deposit, - withdrawal, 0 for a send inside the pool. */
  publicAmount: bigint;
  /** The asset the public amount moves; ignored by the circuit when the public amount is 0. */
  publicAsset: bigint;
  relayerFee: bigint;
  refund: bigint;
  /** The MOOR fee the fee lane pays on its native coin (`feeLaneMoorFeeFor` in ext-data.ts). */
  feeLaneMoorFee: bigint;
  extDataHash: bigint;
}

export type CircuitInput = Record<string, bigint | bigint[] | bigint[][]>;

export interface JoinSplitWitness {
  input: CircuitInput;
  /** The public signals the verifier expects, in PUBLIC_INPUTS order. */
  publicSignals: bigint[];
  nullifiers: [bigint, bigint, bigint];
  /** The created notes (main outputs, then the fee output), with their rho and asset filled in. */
  outputs: [Note, Note, Note];
  commitments: [bigint, bigint, bigint];
}

function pathFor(tree: IncrementalMerkleTree, position: number) {
  if (!Number.isInteger(position) || position < 0 || position >= 2 ** TREE_DEPTH) {
    throw new RangeError('position must be an integer below 2^32');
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
  const spends = [...request.mainInputs, request.feeInput];
  const paths = spends.map((s) => pathFor(tree, s.position));
  const nullifiers = spends.map((s) =>
    spendNullifier(domain, key.nk, s.note, BigInt(s.position)),
  ) as [bigint, bigint, bigint];

  const specs = [...request.mainOutputs, request.feeOutput];
  const outputs = specs.map((spec, j) => ({
    value: spec.value,
    assetId: j === FEE_SLOT ? request.feeAsset : request.assetId,
    owner: spec.owner,
    rho: outputRho(nullifiers, j),
    rseed: spec.rseed,
  })) as [Note, Note, Note];
  const commitments = outputs.map((note) => noteCommitment(domain, note)) as [
    bigint,
    bigint,
    bigint,
  ];

  const input: CircuitInput = {
    root: tree.root,
    nullifier: nullifiers,
    commitment: commitments,
    publicAmount: publicAmountField(request.publicAmount),
    publicAsset: assertFieldElement(request.publicAsset, 'publicAsset'),
    relayerFee: assertFieldElement(request.relayerFee, 'relayerFee'),
    refund: assertFieldElement(request.refund, 'refund'),
    feeLaneMoorFee: assertFieldElement(request.feeLaneMoorFee, 'feeLaneMoorFee'),
    feeAsset: assertFieldElement(request.feeAsset, 'feeAsset'),
    extDataHash: assertFieldElement(request.extDataHash, 'extDataHash'),
    domain: assertFieldElement(domain, 'domain'),
    ask: key.ask,
    nk: key.nk,
    assetId: request.assetId,
    publicAmountNegative: request.publicAmount < 0n ? 1n : 0n,
    inValue: spends.map((s) => s.note.value),
    inRho: spends.map((s) => s.note.rho),
    inRcm: spends.map((s) => noteRcm(s.note.rseed, s.note.rho)),
    inDiversifier: spends.map((s) => s.diversifier),
    inPathElements: paths.map((p) => [...p.pathElements]),
    inPathIndices: paths.map((p) => p.pathIndices.map(BigInt)),
    outValue: outputs.map((n) => n.value),
    outOwner: outputs.map((n) => n.owner),
    outRcm: outputs.map((n) => noteRcm(n.rseed, n.rho)),
  };
  return { input, publicSignals: publicSignalsOf(input), nullifiers, outputs, commitments };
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
  return { value: 0n, assetId, owner: diversifiedOwner(ownerKey(key), diversifier), rho, rseed };
}
