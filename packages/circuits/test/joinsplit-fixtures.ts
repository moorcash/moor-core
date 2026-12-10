import { createHash } from 'node:crypto';

import {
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
  hash,
  moorFeeOnTop,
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
  };
  return { note, diversifier: d, position: tree.insert(noteCommitment(DOMAIN, note)) };
}

/** cm without the u128 check of noteCommitment, for notes the tests forge on purpose. */
export function rawCommitment(note: Note): bigint {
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
  };
  return { note, diversifier: 1n, position: tree.insert(rawCommitment(note)) };
}

export const notes = {
  token700: aliceNote('token700', 700_000_000n, TOKEN, 1n),
  token300: aliceNote('token300', 300_000_000n, TOKEN, 2n),
  native1: aliceNote('native1', ETHER, NATIVE, 1n),
  nativeHalf: aliceNote('nativeHalf', ETHER / 2n, NATIVE, 3n),
  oversized: oversizedNote(),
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

const NO_CIPHERTEXTS: ExtData['ciphertextHashes'] = [field('ct0'), field('ct1'), field('ct2')];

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
    ...overrides,
  };
}

type Lanes = Pick<JoinSplitRequest, 'mainInputs' | 'feeInput' | 'mainOutputs' | 'feeOutput'> &
  Partial<Pick<JoinSplitRequest, 'key' | 'assetId' | 'publicAsset'>>;

/** Builds a request whose amounts come from ExtData, as the contract computes them. */
export function transaction(lanes: Lanes, data: ExtData): JoinSplitWitness {
  const assetId = lanes.assetId ?? TOKEN;
  const publicAmount = signedPublicAmount(data);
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
    relayerFee: data.relayerFee,
    refund: data.refund,
    feeLaneMoorFee: data.feeLaneMoorFee,
    extDataHash: extDataHash(data),
  });
}

const TOKEN_ADDRESS_INT = BigInt(`0x${Buffer.from(TOKEN_ADDRESS).toString('hex')}`);
const RECIPIENT = BigInt(`0x${Buffer.from(bytes('recipient', 20)).toString('hex')}`);

/**
 * Both relayed scenarios pay 0.003 ETH out of the fee lane (relayer fee, plus refund for the withdrawal), and 0.10%
 * on it with the fee included: E_fee = relayerFee + refund + feeLaneMoorFee.
 */
export const FEE_LANE_MOOR_FEE = moorFeeOnTop(3n * 10n ** 15n);

const noFee = { feeInput: dummyInput('fee', NATIVE), feeOutput: zeroOutput('fee') };

/** The valid transactions every positive test proves and every negative test starts from. */
export const scenarios = {
  deposit: () =>
    transaction(
      {
        mainInputs: [dummyInput('a', TOKEN), dummyInput('bb', TOKEN)],
        mainOutputs: [
          output('deposit', 1_000_000_000n, alice.owner(4n)),
          zeroOutput('deposit-pad'),
        ],
        ...noFee,
      },
      ext({ extAmount: 1_000_000_000n, token: TOKEN_ADDRESS_INT }),
    ),
  selfSubmittedSend: () =>
    transaction(
      {
        mainInputs: [notes.token700, notes.token300],
        mainOutputs: [
          output('to-bob', 600_000_000n, bob.owner(9n)),
          output('change', 400_000_000n, alice.owner(5n)),
        ],
        ...noFee,
      },
      ext({}),
    ),
  relayedSend: () =>
    transaction(
      {
        mainInputs: [notes.token700, notes.token300],
        mainOutputs: [
          output('to-bob', 600_000_000n, bob.owner(9n)),
          output('change', 400_000_000n, alice.owner(5n)),
        ],
        feeInput: notes.native1,
        feeOutput: output(
          'fee-change',
          ETHER - 3n * 10n ** 15n - FEE_LANE_MOOR_FEE,
          alice.owner(6n),
        ),
      },
      ext({ relayerFee: 3n * 10n ** 15n, feeLaneMoorFee: FEE_LANE_MOOR_FEE }),
    ),
  relayedWithdrawalWithRefund: () =>
    transaction(
      {
        mainInputs: [notes.token700, dummyInput('w', TOKEN)],
        mainOutputs: [output('w-change', 199_500_000n, alice.owner(5n)), zeroOutput('w-pad')],
        feeInput: notes.nativeHalf,
        feeOutput: output(
          'w-fee-change',
          ETHER / 2n - 3n * 10n ** 15n - FEE_LANE_MOOR_FEE,
          alice.owner(6n),
        ),
      },
      ext({
        recipient: RECIPIENT,
        extAmount: -500_000_000n,
        moorFee: 500_000n,
        relayerFee: 2n * 10n ** 15n,
        refund: 10n ** 15n,
        feeLaneMoorFee: FEE_LANE_MOOR_FEE,
        token: TOKEN_ADDRESS_INT,
      }),
    ),
  selfSubmittedNativeWithdrawal: () =>
    transaction(
      {
        assetId: NATIVE,
        mainInputs: [notes.native1, dummyInput('n', NATIVE)],
        mainOutputs: [
          output('n-change', ETHER - 400_400_000_000_000_000n, alice.owner(5n)),
          zeroOutput('n-pad'),
        ],
        ...noFee,
      },
      ext({ recipient: RECIPIENT, extAmount: -400n * 10n ** 15n, moorFee: 400n * 10n ** 12n }),
    ),
};
