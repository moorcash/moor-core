import { createHash } from 'node:crypto';

import {
  ASSOC_TREE_DEPTH,
  CHAIN_FAMILY_EVM,
  IncrementalMerkleTree,
  assetIdOf,
  buildJoinSplit,
  deriveAccountKey,
  deriveSpendingKey,
  diversifiedOwner,
  domainValue,
  dummyNote,
  extDataHash,
  NOTE_COMMITMENT_TAG,
  NOTE_OWNER_TAG,
  hash,
  nativeAssetId,
  noteCommitment,
  noteRcm,
  ownerKey,
  signedPublicAmount,
} from '../src/index';
import type {
  ExtData,
  JoinSplitRequest,
  JoinSplitWitness,
  MainOutputSpec,
  Note,
  OutputSpec,
  SpendInput,
  SpendingKey,
} from '../src/index';
import { fieldElements } from './inputs';

function bytes(label: string, length = 32): Uint8Array {
  return Uint8Array.from(
    createHash('sha256').update(`moor-joinsplit-test/${label}`).digest(),
  ).subarray(0, length);
}

function field(label: string): bigint {
  return fieldElements(`joinsplit/${label}`, 1)[0]!;
}

// A testnet chain id and made-up pool and token: nothing here names a real deployment.
export const CHAIN_ID = 84532n;
export const DOMAIN = domainValue(CHAIN_FAMILY_EVM, CHAIN_ID, bytes('pool'));
export const NATIVE = nativeAssetId(CHAIN_FAMILY_EVM, CHAIN_ID);
const TOKEN_ADDRESS = bytes('token', 20);
export const TOKEN = assetIdOf(CHAIN_FAMILY_EVM, CHAIN_ID, TOKEN_ADDRESS);
/** A second made-up token, the output asset of the token-to-token swap. */
export const TOKEN_B = assetIdOf(CHAIN_FAMILY_EVM, CHAIN_ID, bytes('token-b', 20));

export interface Account {
  key: SpendingKey;
  /** owner_d of this account's address with diversifier d. */
  owner(d: bigint): bigint;
}

function account(name: string): Account {
  const m = new Uint8Array([...bytes(`m/${name}/0`), ...bytes(`m/${name}/1`)]);
  const key = deriveSpendingKey(deriveAccountKey(m, CHAIN_FAMILY_EVM, CHAIN_ID, 0));
  const ok = ownerKey(key);
  return { key, owner: (d) => diversifiedOwner(ok, d) };
}

export const alice = account('alice');
export const bob = account('bob');

export const ETHER = 10n ** 18n;

/** The deposit label every note of Alice's in the tree carries (one source, so merging keeps it). */
export const ALICE_LABEL = field('label/alice');
/** A label from some other deposit, which an association set may hold instead of Alice's. */
export const OTHER_LABEL = field('label/other');

/** An association tree (ADR-0034 C9) holding the given labels at positions 0, 1, ... */
export function associationTree(...labels: bigint[]): IncrementalMerkleTree {
  const set = new IncrementalMerkleTree(ASSOC_TREE_DEPTH);
  labels.forEach((label) => set.insert(label));
  return set;
}

/** Alice's notes in the tree; the rho values stand in for the nullifiers of the transactions that made them. */
export const tree = new IncrementalMerkleTree();
fieldElements('joinsplit/filler', 3).forEach((leaf) => tree.insert(leaf));

function aliceNote(label: string, value: bigint, assetId: bigint, d: bigint): SpendInput {
  const note: Note = {
    value,
    assetId,
    owner: alice.owner(d),
    rho: field(`rho/${label}`),
    rseed: bytes(`rseed/${label}`),
    label: ALICE_LABEL,
  };
  return { note, diversifier: d, position: tree.insert(noteCommitment(DOMAIN, note)) };
}

/** P = H(note-owner; owner, rho, rcm, label) without range checks, for notes the tests forge on purpose. */
export function rawOwnerCommitment(note: Note): bigint {
  return hash(NOTE_OWNER_TAG, [note.owner, note.rho, noteRcm(note.rseed, note.rho), note.label]);
}

/** cm without the u128 check of noteCommitment, for notes the tests forge on purpose. */
export function rawCommitment(note: Note): bigint {
  return hash(NOTE_COMMITMENT_TAG, [DOMAIN, note.value, note.assetId, rawOwnerCommitment(note)]);
}

/** The flat commitment ADR-0030 replaced, H(note-cm; D, value, asset_id, owner, rho, rcm), for rejection tests. */
export function flatCommitment(note: Note): bigint {
  return hash(NOTE_COMMITMENT_TAG, [
    DOMAIN,
    note.value,
    note.assetId,
    note.owner,
    note.rho,
    noteRcm(note.rseed, note.rho),
  ]);
}

/** A leaf with a value of 2^128, which no valid transaction can create; it lets a test try to spend one. */
function oversizedNote(): SpendInput {
  const note: Note = {
    value: 1n << 128n,
    assetId: TOKEN,
    owner: alice.owner(1n),
    rho: field('rho/oversized'),
    rseed: bytes('rseed/oversized'),
    label: ALICE_LABEL,
  };
  return { note, diversifier: 1n, position: tree.insert(rawCommitment(note)) };
}

/** A note of Alice's whose leaf is the superseded flat commitment, so it is not a member under the nested one. */
function flatNote(): SpendInput {
  const note: Note = {
    value: 250_000_000n,
    assetId: TOKEN,
    owner: alice.owner(1n),
    rho: field('rho/flat'),
    rseed: bytes('rseed/flat'),
    label: ALICE_LABEL,
  };
  return { note, diversifier: 1n, position: tree.insert(flatCommitment(note)) };
}

export const notes = {
  token700: aliceNote('token700', 700_000_000n, TOKEN, 1n),
  token300: aliceNote('token300', 300_000_000n, TOKEN, 2n),
  native1: aliceNote('native1', ETHER, NATIVE, 1n),
  nativeHalf: aliceNote('nativeHalf', ETHER / 2n, NATIVE, 3n),
  oversized: oversizedNote(),
  flat: flatNote(),
};

/** A zero-value input for an unused slot; its position lies outside the filled tree. */
export function dummyInput(
  label: string,
  assetId: bigint,
  position = 1_000 + label.length,
): SpendInput {
  return {
    note: dummyNote(
      alice.key,
      7n,
      assetId,
      field(`dummy-rho/${label}`),
      bytes(`dummy-rseed/${label}`),
    ),
    diversifier: 7n,
    position,
  };
}

export function output(label: string, value: bigint, owner: bigint): OutputSpec {
  return { value, owner, rseed: bytes(`out-rseed/${label}`) };
}

export function zeroOutput(label: string): OutputSpec {
  return output(label, 0n, alice.owner(7n));
}

/** A main output in the swap's output asset. */
export function outputOut(label: string, value: bigint, owner: bigint): MainOutputSpec {
  return { ...output(label, value, owner), asset: 'out' };
}

type MainOutputs = JoinSplitRequest['mainOutputs'];

/** The given main outputs, then zero-value notes up to the four main slots. */
export function mainOutputs(label: string, ...outputs: MainOutputSpec[]): MainOutputs {
  const padded = [...outputs];
  while (padded.length < 4) padded.push(zeroOutput(`${label}-pad${padded.length}`));
  if (padded.length !== 4) throw new RangeError('at most four main outputs');
  return padded as unknown as MainOutputs;
}

const NO_CIPHERTEXTS: ExtData['ciphertextHashes'] = [
  field('ct0'),
  field('ct1'),
  field('ct2'),
  field('ct3'),
  field('ct4'),
];

export function ext(overrides: Partial<ExtData>): ExtData {
  return {
    recipient: 0n,
    relayer: 0n,
    extAmount: 0n,
    relayerFee: 0n,
    refund: 0n,
    moorFee: 0n,
    feeLaneMoorFee: 0n,
    deadline: 1_900_000_000n,
    token: 0n,
    ciphertextHashes: NO_CIPHERTEXTS,
    swapDataHash: 0n,
    ...overrides,
  };
}

type Lanes = Pick<JoinSplitRequest, 'mainInputs' | 'feeInput' | 'mainOutputs' | 'feeOutput'> &
  Partial<
    Pick<
      JoinSplitRequest,
      | 'key'
      | 'assetId'
      | 'publicAsset'
      | 'assetOut'
      | 'publicAmountOut'
      | 'publicAssetOut'
      | 'depositSecret'
      | 'association'
      | 'surplus'
    >
  >;

/** Builds a request whose amounts come from ExtData, as the contract computes them. */
export function transaction(lanes: Lanes, data: ExtData): JoinSplitWitness {
  const assetId = lanes.assetId ?? TOKEN;
  const publicAmount = signedPublicAmount(data);
  const publicAmountOut = lanes.publicAmountOut ?? 0n;
  return buildJoinSplit({
    domain: DOMAIN,
    tree,
    key: lanes.key ?? alice.key,
    assetId,
    feeAsset: NATIVE,
    mainInputs: lanes.mainInputs,
    feeInput: lanes.feeInput,
    mainOutputs: lanes.mainOutputs,
    feeOutput: lanes.feeOutput,
    publicAmount,
    publicAsset: lanes.publicAsset ?? (publicAmount === 0n ? 0n : assetId),
    assetOut: lanes.assetOut ?? 0n,
    publicAmountOut,
    publicAssetOut: lanes.publicAssetOut ?? (publicAmountOut === 0n ? 0n : (lanes.assetOut ?? 0n)),
    relayerFee: data.relayerFee,
    refund: data.refund,
    extDataHash: extDataHash(data),
    depositSecret: lanes.depositSecret,
    association: lanes.association,
    // A swap binds its surplus note's P; every swap here gives the surplus to Alice.
    surplus: lanes.surplus ?? (publicAmountOut === 0n ? undefined : SURPLUS),
  });
}

/** Alice's surplus note in the swap scenarios. */
export const SURPLUS = { owner: alice.owner(12n), rseed: bytes('rseed/surplus') };

const TOKEN_ADDRESS_INT = BigInt(`0x${Buffer.from(TOKEN_ADDRESS).toString('hex')}`);
const RECIPIENT = BigInt(`0x${Buffer.from(bytes('recipient', 20)).toString('hex')}`);

// Both relayed scenarios pay 0.003 ETH out of the fee lane (relayer fee, plus refund for the withdrawal), with no MOOR
// fee on it (ADR-0033 F1).

const noFee = { feeInput: dummyInput('fee', NATIVE), feeOutput: zeroOutput('fee') };

/** The 0.20% swap fee on the amount entered E, halves up (ADR-0030 P6, ADR-0025 A4). Test-side only for now. */
export function swapFeeOf(entered: bigint): bigint {
  return (entered * 20n + 5_000n) / 10_000n;
}

const SWAP_DATA_HASH = field('swap-data');

/** E = 600 tokens (6 decimals) entered into a swap out of 1,000, with the 0.20% fee inside E. */
const SWAP_ENTERED = 600_000_000n;
const SWAP_FEE = swapFeeOf(SWAP_ENTERED);
/** The minimum output in TOKEN_B (9 decimals, made up), held by the three output-asset notes in the proof. */
export const SWAP_MIN_OUT = 5_000_000_000n;

const NATIVE_SWAP_MIN_OUT = 500n * 10n ** 15n;
const NATIVE_INPUT_SWAP_MIN_OUT = 1_250_000_000n;

/** The valid transactions every positive test proves and every negative test starts from. */
export const scenarios = {
  deposit: () =>
    transaction(
      {
        mainInputs: [dummyInput('a', TOKEN), dummyInput('bb', TOKEN)],
        mainOutputs: mainOutputs('deposit', output('deposit', 1_000_000_000n, alice.owner(4n))),
        ...noFee,
      },
      ext({ extAmount: 1_000_000_000n, token: TOKEN_ADDRESS_INT }),
    ),
  selfSubmittedSend: () =>
    transaction(
      {
        mainInputs: [notes.token700, notes.token300],
        mainOutputs: mainOutputs(
          'send',
          output('to-bob', 600_000_000n, bob.owner(9n)),
          output('change', 400_000_000n, alice.owner(5n)),
        ),
        ...noFee,
      },
      ext({}),
    ),
  relayedSend: () =>
    transaction(
      {
        mainInputs: [notes.token700, notes.token300],
        mainOutputs: mainOutputs(
          'relayed-send',
          output('to-bob', 600_000_000n, bob.owner(9n)),
          output('change', 400_000_000n, alice.owner(5n)),
        ),
        feeInput: notes.native1,
        feeOutput: output('fee-change', ETHER - 3n * 10n ** 15n, alice.owner(6n)),
      },
      ext({ relayerFee: 3n * 10n ** 15n }),
    ),
  relayedWithdrawalWithRefund: () =>
    transaction(
      {
        mainInputs: [notes.token700, dummyInput('w', TOKEN)],
        mainOutputs: mainOutputs('w', output('w-change', 199_500_000n, alice.owner(5n))),
        feeInput: notes.nativeHalf,
        feeOutput: output('w-fee-change', ETHER / 2n - 3n * 10n ** 15n, alice.owner(6n)),
      },
      ext({
        recipient: RECIPIENT,
        extAmount: -500_000_000n,
        moorFee: 500_000n,
        relayerFee: 2n * 10n ** 15n,
        refund: 10n ** 15n,
        token: TOKEN_ADDRESS_INT,
      }),
    ),
  selfSubmittedNativeWithdrawal: () =>
    transaction(
      {
        assetId: NATIVE,
        mainInputs: [notes.native1, dummyInput('n', NATIVE)],
        mainOutputs: mainOutputs(
          'n',
          output('n-change', ETHER - 400_400_000_000_000_000n, alice.owner(5n)),
        ),
        ...noFee,
      },
      ext({ recipient: RECIPIENT, extAmount: -400n * 10n ** 15n, moorFee: 400n * 10n ** 12n }),
    ),
  // A relayed token-to-token swap with change in the input asset: E = 600 of 1,000 tokens, publicAmount = -E, the
  // change stays in the input asset and three notes in TOKEN_B hold minOut (two to Bob, Alice's own one).
  relayedSwapWithChange: () =>
    transaction(
      {
        assetOut: TOKEN_B,
        publicAmountOut: SWAP_MIN_OUT,
        mainInputs: [notes.token700, notes.token300],
        mainOutputs: [
          output('s-change', 1_000_000_000n - SWAP_ENTERED, alice.owner(5n)),
          outputOut('s-bob-1', 2_000_000_000n, bob.owner(9n)),
          outputOut('s-bob-2', 1_500_000_000n, bob.owner(10n)),
          outputOut('s-alice', SWAP_MIN_OUT - 3_500_000_000n, alice.owner(11n)),
        ],
        feeInput: notes.native1,
        feeOutput: output('s-fee-change', ETHER - 3n * 10n ** 15n, alice.owner(6n)),
      },
      ext({
        extAmount: -(SWAP_ENTERED - SWAP_FEE),
        moorFee: SWAP_FEE,
        relayerFee: 3n * 10n ** 15n,
        token: TOKEN_ADDRESS_INT,
        swapDataHash: SWAP_DATA_HASH,
      }),
    ),
  // A self-submitted token-to-native swap that spends one whole note, so there is no change and all four main
  // outputs are in the output asset.
  swapToNativeWithoutChange: () =>
    transaction(
      {
        assetOut: NATIVE,
        publicAmountOut: NATIVE_SWAP_MIN_OUT,
        mainInputs: [notes.token700, dummyInput('sn', TOKEN)],
        mainOutputs: [
          outputOut('sn-alice', 150n * 10n ** 15n, alice.owner(5n)),
          outputOut('sn-bob-1', 200n * 10n ** 15n, bob.owner(9n)),
          outputOut('sn-bob-2', 100n * 10n ** 15n, bob.owner(10n)),
          outputOut('sn-bob-3', 50n * 10n ** 15n, bob.owner(12n)),
        ],
        ...noFee,
      },
      ext({
        extAmount: -(700_000_000n - swapFeeOf(700_000_000n)),
        moorFee: swapFeeOf(700_000_000n),
        token: TOKEN_ADDRESS_INT,
        swapDataHash: SWAP_DATA_HASH,
      }),
    ),
  // A relayed native-to-token swap: the relayer fee and its fee-lane MOOR fee come from the fee lane, not from the
  // swap input (ADR-0030 P6), so the fee-lane note is a second native note.
  relayedSwapFromNative: () =>
    transaction(
      {
        assetId: NATIVE,
        assetOut: TOKEN,
        publicAmountOut: NATIVE_INPUT_SWAP_MIN_OUT,
        mainInputs: [notes.nativeHalf, dummyInput('sf', NATIVE)],
        mainOutputs: [
          output('sf-change', ETHER / 2n - ETHER / 5n, alice.owner(5n)),
          outputOut('sf-bob', 1_000_000_000n, bob.owner(9n)),
          outputOut('sf-alice', NATIVE_INPUT_SWAP_MIN_OUT - 1_000_000_000n, alice.owner(11n)),
          zeroOutput('sf-pad'),
        ],
        feeInput: notes.native1,
        feeOutput: output('sf-fee-change', ETHER - 3n * 10n ** 15n, alice.owner(6n)),
      },
      ext({
        extAmount: -(ETHER / 5n - swapFeeOf(ETHER / 5n)),
        moorFee: swapFeeOf(ETHER / 5n),
        relayerFee: 3n * 10n ** 15n,
        token: 0n,
        swapDataHash: SWAP_DATA_HASH,
      }),
    ),
};
