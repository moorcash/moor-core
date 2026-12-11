/**
 * UNSAFE, TEST ONLY. Builds the join-split with the UNSAFE 2^16 test powers of tau (test/unsafe-ptau.ts), writes the
 * matching verifier contract and proves a sequence of real transactions for the contract tests (P1 actions, then
 * Private Swaps against a mock router whose reference rates are written into the fixture):
 *   contracts/src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol
 *   contracts/test/fixtures/joinsplit-vk-unsafe-test.json
 *   contracts/test/fixtures/pool-transactions.json
 * The verifier and the proofs come from the same key, so regenerate them together (this script does). Anyone can
 * forge proofs against these keys; they exist so the forge tests can run the full flow with real proofs.
 *
 *   pnpm --filter @moor/circuits sol:fixtures
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { keccak_256 } from '@noble/hashes/sha3';
import * as snarkjs from 'snarkjs';

import {
  BLS12_381_R,
  CHAIN_FAMILY_EVM,
  FEE_OUTPUT_SLOT,
  MAIN_OUTPUTS,
  IncrementalMerkleTree,
  assetIdOf,
  buildJoinSplit,
  deriveAccountKey,
  deriveSpendingKey,
  diversifiedOwner,
  domainValue,
  dummyNote,
  extDataHash,
  feeLaneMoorFeeFor,
  moorFeeOf,
  moorFeeOnTop,
  nativeAssetId,
  noteCommitmentFromOwner,
  noteOwnerCommitment,
  noteRcm,
  outputRho,
  ownerKey,
  signedPublicAmount,
  encodeV3Path,
  swapDataHash,
  swapFeeOf,
} from '../../src/index';
import type {
  ExtData,
  JoinSplitRequest,
  JoinSplitWitness,
  MainOutputSpec,
  Note,
  SpendInput,
  SpendingKey,
  SwapData,
} from '../../src/index';
import { UNSAFE_DIR, unsafeTestPtau } from '../../test/unsafe-ptau';
import { BUILD_DIR, CIRCUITS_DIR, compileCircuit } from '../circom';
import { writeFormatted } from '../write-formatted';
import { CONTRACTS_FIXTURES, CONTRACTS_SRC, hex32, writeSolidity } from './paths';
import { renderVerifier } from './verifier-sol';
import type { VerificationKeyJson } from './verifier-sol';

const VERIFIER_NAME = 'JoinSplitVerifier_UNSAFE_TEST_KEYS';
const POWER = 16;

function digest(label: string): Buffer {
  return createHash('sha256').update(`moor-pool-fixtures/${label}`).digest();
}

function addressOf(label: string): string {
  return `0x${digest(label).subarray(0, 20).toString('hex')}`;
}

function field(label: string): bigint {
  return BigInt(`0x${digest(label).toString('hex')}`) % BLS12_381_R;
}

const hexBytes = (b: Uint8Array) => `0x${Buffer.from(b).toString('hex')}`;
const addressInt = (a: string) => BigInt(a);
const addressBytes = (a: string) => Buffer.from(a.slice(2), 'hex');

// Base Sepolia's chain id; the forge tests set it with vm.chainId and deploy at these made-up addresses.
const CHAIN_ID = 84532n;
const POOL = addressOf('pool');
const USDC = addressOf('usdc');
// A second ERC-20 for token-to-token swaps, and the wrapped native coin the router trades instead of the native coin.
const DAI = addressOf('dai');
const WETH = addressOf('weth');
const ALICE_ADDRESS = addressOf('alice');
const RELAYER_ADDRESS = addressOf('relayer');
const RECIPIENT_ADDRESS = addressOf('recipient');
const DEADLINE = 4_102_444_800n;

const DOMAIN = domainValue(
  CHAIN_FAMILY_EVM,
  CHAIN_ID,
  Buffer.concat([Buffer.alloc(12), addressBytes(POOL)]),
);
const NATIVE = nativeAssetId(CHAIN_FAMILY_EVM, CHAIN_ID);
const USDC_ASSET = assetIdOf(CHAIN_FAMILY_EVM, CHAIN_ID, addressBytes(USDC));
const DAI_ASSET = assetIdOf(CHAIN_FAMILY_EVM, CHAIN_ID, addressBytes(DAI));
const ETHER = 10n ** 18n;

interface Account {
  key: SpendingKey;
  owner(d: bigint): bigint;
}

function account(name: string): Account {
  const m = Buffer.concat([digest(`m/${name}/0`), digest(`m/${name}/1`)]);
  const key = deriveSpendingKey(deriveAccountKey(m, CHAIN_FAMILY_EVM, CHAIN_ID, 0));
  const ok = ownerKey(key);
  return { key, owner: (d) => diversifiedOwner(ok, d) };
}

const alice = account('alice');
const bob = account('bob');
const tree = new IncrementalMerkleTree();
/** Every leaf inserted into `tree`, so a swap's root after can be computed on a copy. */
const leaves: bigint[] = [];

function insertLeaf(leaf: bigint): number {
  leaves.push(leaf);
  return tree.insert(leaf);
}

function rootWith(extra: readonly bigint[]): bigint {
  const copy = new IncrementalMerkleTree();
  for (const leaf of [...leaves, ...extra]) copy.insert(leaf);
  return copy.root;
}

interface Output {
  spec: MainOutputSpec;
  diversifier: bigint;
}

function output(
  label: string,
  value: bigint,
  owner: Account,
  d: bigint,
  asset: 'in' | 'out' = 'in',
): Output {
  return {
    spec: { value, owner: owner.owner(d), rseed: digest(`out-rseed/${label}`), asset },
    diversifier: d,
  };
}

function dummy(label: string, assetId: bigint, key: SpendingKey): SpendInput {
  return {
    note: dummyNote(key, 7n, assetId, field(`dummy-rho/${label}`), digest(`dummy-rseed/${label}`)),
    diversifier: 7n,
    position: 4_000_000 + Number(field(`dummy-pos/${label}`) % 1_000_000n),
  };
}

interface Built {
  name: string;
  sender: string;
  value: bigint;
  ext: ExtData;
  ciphertexts: Buffer[];
  witness: JoinSplitWitness;
  firstLeafIndex: number;
  rootAfter: bigint;
  spendable: SpendInput[];
  swap?: BuiltSwap;
}

interface BuiltSwap {
  data: SwapData;
  surplusCiphertext: Buffer;
  /** The router output the tests set by default, and the surplus note it gives. */
  referenceAmountOut: bigint;
  surplusCommitment: bigint;
}

interface Request {
  name: string;
  sender: string;
  value?: bigint;
  key?: SpendingKey;
  assetId: bigint;
  mainInputs: [SpendInput, SpendInput];
  feeInput: SpendInput;
  /** One to four main outputs; zero-value notes to Alice fill the remaining main slots. */
  mainOutputs: Output[];
  feeOutput: Output;
  ext: Omit<ExtData, 'relayer' | 'deadline' | 'ciphertextHashes' | 'swapDataHash'>;
}

function build(request: Request): Built {
  const mainOutputs = [...request.mainOutputs];
  while (mainOutputs.length < MAIN_OUTPUTS) {
    mainOutputs.push(output(`${request.name}/pad${mainOutputs.length}`, 0n, alice, 7n));
  }
  if (mainOutputs.length !== MAIN_OUTPUTS) throw new Error('at most four main outputs');
  const outputs = [...mainOutputs, request.feeOutput];
  const ciphertexts = outputs.map((_, j) =>
    Buffer.concat([
      digest(`ct/${request.name}/${j}/0`),
      digest(`ct/${request.name}/${j}/1`),
      digest(`ct/${request.name}/${j}/2`),
    ]),
  );
  const ext: ExtData = {
    ...request.ext,
    relayer: 0n,
    deadline: DEADLINE,
    ciphertextHashes: ciphertexts.map(keccakInt) as unknown as ExtData['ciphertextHashes'],
    swapDataHash: 0n,
  };

  const publicAmount = signedPublicAmount(ext);
  const witness = buildJoinSplit({
    domain: DOMAIN,
    tree,
    key: request.key ?? alice.key,
    assetId: request.assetId,
    feeAsset: NATIVE,
    mainInputs: request.mainInputs,
    feeInput: request.feeInput,
    mainOutputs: mainOutputs.map((o) => o.spec) as unknown as JoinSplitRequest['mainOutputs'],
    feeOutput: request.feeOutput.spec,
    publicAmount,
    publicAsset: publicAmount === 0n ? 0n : request.assetId,
    relayerFee: ext.relayerFee,
    refund: ext.refund,
    feeLaneMoorFee: ext.feeLaneMoorFee,
    extDataHash: extDataHash(ext),
  });
  const firstLeafIndex = tree.size;
  const spendable = witness.outputs.map((note: Note, j) => ({
    note,
    diversifier: outputs[j]!.diversifier,
    position: insertLeaf(witness.commitments[j]!),
  }));
  return {
    name: request.name,
    sender: request.sender,
    value: request.value ?? 0n,
    ext,
    ciphertexts,
    witness,
    firstLeafIndex,
    rootAfter: tree.root,
    spendable,
  };
}

interface SwapRequest {
  name: string;
  sender: string;
  /** Token addresses as integers, 0 for the native coin. */
  tokenIn: bigint;
  tokenOut: bigint;
  assetIn: bigint;
  assetOut: bigint;
  path: Uint8Array;
  /** E, what leaves the input notes: amountIn plus the 0.20% swap fee. */
  entered: bigint;
  relayerFee: bigint;
  mainInputs: [SpendInput, SpendInput];
  feeInput: SpendInput;
  /** Main outputs: input-asset change and output-asset notes; minOut is the total of the 'out' ones. */
  mainOutputs: Output[];
  feeOutput: Output;
  surplusOwner: Account;
  surplusDiversifier: bigint;
  referenceAmountOut: bigint;
}

/**
 * A Private Swap (ADR-0030 P5): the proof spends E of the input asset and makes the in-proof output-asset notes worth
 * minOut; the Pool makes the surplus note from P_s on chain. Built against the current tree but not inserted into it,
 * so every swap fixture can be submitted after the P1 fixtures in any order.
 */
function buildSwap(request: SwapRequest): Built {
  const mainOutputs = [...request.mainOutputs];
  while (mainOutputs.length < MAIN_OUTPUTS) {
    mainOutputs.push(output(`${request.name}/pad${mainOutputs.length}`, 0n, alice, 7n));
  }
  const outputs = [...mainOutputs, request.feeOutput];
  const ciphertext = (j: number | string) =>
    Buffer.concat([0, 1, 2].map((k) => digest(`ct/${request.name}/${j}/${k}`)));
  const ciphertexts = outputs.map((_, j) => ciphertext(j));
  const surplusCiphertext = ciphertext('surplus');
  const minOut = mainOutputs
    .filter((o) => o.spec.asset === 'out')
    .reduce((sum, o) => sum + o.spec.value, 0n);
  const fee = swapFeeOf(request.entered);
  const amountIn = request.entered - fee;
  if (swapFeeOf(amountIn + fee) !== fee) throw new Error(`${request.name}: inconsistent swap fee`);

  const amounts = { extAmount: -amountIn, moorFee: fee };
  const witnessFor = (extDataHashValue: bigint, feeLaneMoorFee: bigint) =>
    buildJoinSplit({
      domain: DOMAIN,
      tree,
      key: alice.key,
      assetId: request.assetIn,
      assetOut: request.assetOut,
      feeAsset: NATIVE,
      mainInputs: request.mainInputs,
      feeInput: request.feeInput,
      mainOutputs: mainOutputs.map((o) => o.spec) as unknown as JoinSplitRequest['mainOutputs'],
      feeOutput: request.feeOutput.spec,
      publicAmount: signedPublicAmount(amounts),
      publicAsset: request.assetIn,
      publicAmountOut: minOut,
      publicAssetOut: request.assetOut,
      relayerFee: request.relayerFee,
      refund: 0n,
      feeLaneMoorFee,
      extDataHash: extDataHashValue,
    });

  // The nullifiers do not depend on extDataHash: a first build gives them, so rho_s and P_s are known before the
  // swap data is hashed (rho_s = H(rho; nf_0, nf_1, nf_fee, 5), the next output index after the proof's five).
  const { nullifiers } = witnessFor(0n, 0n);
  const rhoS = outputRho(nullifiers, MAIN_OUTPUTS + 1);
  const surplusP = noteOwnerCommitment(
    request.surplusOwner.owner(request.surplusDiversifier),
    rhoS,
    noteRcm(digest(`surplus-rseed/${request.name}`), rhoS),
  );
  const data: SwapData = {
    tokenOut: request.tokenOut,
    minOut,
    path: request.path,
    surplusP,
    surplusCiphertextHash: keccakInt(surplusCiphertext),
  };
  const ext: ExtData = {
    recipient: 0n,
    relayer: 0n,
    ...amounts,
    relayerFee: request.relayerFee,
    refund: 0n,
    feeLaneMoorFee: 0n,
    deadline: DEADLINE,
    token: request.tokenIn,
    ciphertextHashes: ciphertexts.map(keccakInt) as unknown as ExtData['ciphertextHashes'],
    swapDataHash: swapDataHash(data),
  };
  ext.feeLaneMoorFee = feeLaneMoorFeeFor(ext);
  const witness = witnessFor(extDataHash(ext), ext.feeLaneMoorFee);

  const surplus = request.referenceAmountOut - minOut;
  if (surplus < 0n) throw new Error(`${request.name}: the reference output is below minOut`);
  const surplusCommitment = noteCommitmentFromOwner(DOMAIN, surplus, request.assetOut, surplusP);
  return {
    name: request.name,
    sender: request.sender,
    value: 0n,
    ext,
    ciphertexts,
    witness,
    firstLeafIndex: tree.size,
    rootAfter: rootWith(
      surplus === 0n ? witness.commitments : [...witness.commitments, surplusCommitment],
    ),
    spendable: [],
    swap: {
      data,
      surplusCiphertext,
      referenceAmountOut: request.referenceAmountOut,
      surplusCommitment,
    },
  };
}

function keccakInt(data: Uint8Array): bigint {
  return BigInt(hexBytes(keccak_256(data)));
}

function scenarios(): Built[] {
  const none = (label: string, key = alice.key) => ({
    feeInput: dummy(`${label}/fee`, NATIVE, key),
    feeOutput: output(`${label}/fee`, 0n, alice, 7n),
  });

  const depositUsdc = build({
    name: 'deposit USDC',
    sender: ALICE_ADDRESS,
    assetId: USDC_ASSET,
    mainInputs: [dummy('t0/a', USDC_ASSET, alice.key), dummy('t0/b', USDC_ASSET, alice.key)],
    mainOutputs: [output('t0/0', 1_000_000_000n, alice, 1n), output('t0/1', 0n, alice, 7n)],
    ...none('t0'),
    ext: {
      recipient: 0n,
      extAmount: 1_000_000_000n,
      relayerFee: 0n,
      refund: 0n,
      moorFee: 0n,
      feeLaneMoorFee: 0n,
      token: addressInt(USDC),
    },
  });

  const depositEth = build({
    name: 'deposit ETH',
    sender: ALICE_ADDRESS,
    value: ETHER,
    assetId: NATIVE,
    mainInputs: [dummy('t1/a', NATIVE, alice.key), dummy('t1/b', NATIVE, alice.key)],
    mainOutputs: [output('t1/0', ETHER, alice, 2n), output('t1/1', 0n, alice, 7n)],
    ...none('t1'),
    ext: {
      recipient: 0n,
      extAmount: ETHER,
      relayerFee: 0n,
      refund: 0n,
      moorFee: 0n,
      feeLaneMoorFee: 0n,
      token: 0n,
    },
  });

  // A relayed send to a MOOR address: nothing leaves the token lane, but the relayer fee leaves the pool in native
  // coin, so the fee lane pays 0.10% on it: E_fee = relayerFee + feeLaneMoorFee.
  const sendRelayerFee = 2n * 10n ** 15n;
  const sendFeeLaneFee = moorFeeOnTop(sendRelayerFee);
  const relayedSend = build({
    name: 'relayed private send of USDC, relayer fee and its MOOR fee from the fee lane',
    sender: RELAYER_ADDRESS,
    assetId: USDC_ASSET,
    mainInputs: [depositUsdc.spendable[0]!, dummy('t2/b', USDC_ASSET, alice.key)],
    mainOutputs: [output('t2/0', 600_000_000n, bob, 9n), output('t2/1', 400_000_000n, alice, 3n)],
    feeInput: depositEth.spendable[0]!,
    feeOutput: output('t2/fee', ETHER - sendRelayerFee - sendFeeLaneFee, alice, 4n),
    ext: {
      recipient: 0n,
      extAmount: 0n,
      relayerFee: sendRelayerFee,
      refund: 0n,
      moorFee: 0n,
      feeLaneMoorFee: sendFeeLaneFee,
      token: 0n,
    },
  });

  // A native main lane: E = |extAmount| + moorFee + relayerFee + refund (no relayer here, so E = 0.5 ETH). The change
  // is split in two so the later transactions have a fee-lane note each.
  const ethEntered = ETHER / 2n;
  const ethFee = moorFeeOf(ethEntered);
  const ethNote = relayedSend.spendable[FEE_OUTPUT_SLOT]!;
  const spareFeeNote = ETHER / 10n;
  const selfWithdrawal = build({
    name: 'self-submitted ETH withdrawal',
    sender: ALICE_ADDRESS,
    assetId: NATIVE,
    mainInputs: [ethNote, dummy('t3/b', NATIVE, alice.key)],
    mainOutputs: [
      output('t3/0', ethNote.note.value - ethEntered - spareFeeNote, alice, 5n),
      output('t3/1', spareFeeNote, alice, 10n),
    ],
    ...none('t3'),
    ext: {
      recipient: addressInt(ALICE_ADDRESS),
      extAmount: -(ethEntered - ethFee),
      relayerFee: 0n,
      refund: 0n,
      moorFee: ethFee,
      feeLaneMoorFee: 0n,
      token: 0n,
    },
  });

  // A token main lane: E = |extAmount| + moorFee. E = 100.0005 USDC puts the fee on a half: 100,000.5 -> 100,001.
  // The fee lane pays its own 0.10% on relayerFee + refund, also on a half: E_fee = 1,499,999,999,999,500 wei gives
  // 1,499,999,999,999.5 -> 1,500,000,000,000.
  const usdcEntered = 100_000_500n;
  const usdcFee = moorFeeOf(usdcEntered);
  if (usdcFee !== 100_001n) throw new Error('the half-up case moved');
  const refund = 5n * 10n ** 14n;
  const feeLaneFee = 1_500_000_000_000n;
  const relayerFee = 1_000n * feeLaneFee - 500n - feeLaneFee - refund;
  if (
    moorFeeOf(relayerFee + refund + feeLaneFee) !== feeLaneFee ||
    (relayerFee + refund + feeLaneFee) % 1_000n !== 500n
  )
    throw new Error('the fee-lane half-up case moved');
  const usdcNote = relayedSend.spendable[1]!;
  const feeNote = selfWithdrawal.spendable[0]!;
  const relayedWithdrawal = build({
    name: 'relayed USDC withdrawal with MOOR fee, relayer fee, refund and fee-lane MOOR fee',
    sender: RELAYER_ADDRESS,
    assetId: USDC_ASSET,
    mainInputs: [usdcNote, dummy('t4/b', USDC_ASSET, alice.key)],
    mainOutputs: [
      output('t4/0', usdcNote.note.value - usdcEntered, alice, 6n),
      output('t4/1', 0n, alice, 7n),
    ],
    feeInput: feeNote,
    feeOutput: output('t4/fee', feeNote.note.value - relayerFee - refund - feeLaneFee, alice, 8n),
    ext: {
      recipient: addressInt(RECIPIENT_ADDRESS),
      extAmount: -(usdcEntered - usdcFee),
      relayerFee,
      refund,
      moorFee: usdcFee,
      feeLaneMoorFee: feeLaneFee,
      token: addressInt(USDC),
    },
  });

  // A relayed native withdrawal: the relayer fee and refund are inside the main lane's E, so they pay the MOOR fee
  // once, there, and the fee lane pays none. E = 0.2 ETH = |extAmount| + moorFee + relayerFee + refund.
  const nativeEntered = ETHER / 5n;
  const nativeFee = moorFeeOf(nativeEntered);
  const nativeRelayerFee = 10n ** 15n;
  const nativeRefund = 5n * 10n ** 14n;
  const nativeExt = {
    recipient: addressInt(RECIPIENT_ADDRESS),
    extAmount: -(nativeEntered - nativeFee - nativeRelayerFee - nativeRefund),
    relayerFee: nativeRelayerFee,
    refund: nativeRefund,
    moorFee: nativeFee,
    token: 0n,
    swapDataHash: 0n,
  };
  const mainNote = relayedWithdrawal.spendable[FEE_OUTPUT_SLOT]!;
  const spareNote = selfWithdrawal.spendable[1]!;
  const relayedNativeWithdrawal = build({
    name: 'relayed ETH withdrawal, relayer fee and refund inside the main-lane MOOR fee',
    sender: RELAYER_ADDRESS,
    assetId: NATIVE,
    mainInputs: [mainNote, dummy('t5/b', NATIVE, alice.key)],
    mainOutputs: [
      output(
        't5/0',
        mainNote.note.value - (nativeEntered - nativeRelayerFee - nativeRefund),
        alice,
        11n,
      ),
      output('t5/1', 0n, alice, 7n),
    ],
    feeInput: spareNote,
    feeOutput: output('t5/fee', spareNote.note.value - nativeRelayerFee - nativeRefund, alice, 12n),
    ext: { ...nativeExt, feeLaneMoorFee: feeLaneMoorFeeFor(nativeExt) },
  });

  // Two deposits that split into four notes each, so the swaps below have inputs and fee-lane notes of their own.
  const usdcSplit = [400_000_000n, 300_000_000n, 200_000_000n, 100_000_000n];
  const depositUsdcSplit = build({
    name: 'deposit USDC into four notes',
    sender: ALICE_ADDRESS,
    assetId: USDC_ASSET,
    mainInputs: [dummy('t6/a', USDC_ASSET, alice.key), dummy('t6/b', USDC_ASSET, alice.key)],
    mainOutputs: usdcSplit.map((v, j) => output(`t6/${j}`, v, alice, 20n + BigInt(j))),
    ...none('t6'),
    ext: {
      recipient: 0n,
      extAmount: 1_000_000_000n,
      relayerFee: 0n,
      refund: 0n,
      moorFee: 0n,
      feeLaneMoorFee: 0n,
      token: addressInt(USDC),
    },
  });
  const depositEthSplit = build({
    name: 'deposit ETH into four notes',
    sender: ALICE_ADDRESS,
    value: ETHER,
    assetId: NATIVE,
    mainInputs: [dummy('t7/a', NATIVE, alice.key), dummy('t7/b', NATIVE, alice.key)],
    mainOutputs: [0, 1, 2, 3].map((j) => output(`t7/${j}`, ETHER / 4n, alice, 30n + BigInt(j))),
    ...none('t7'),
    ext: {
      recipient: 0n,
      extAmount: ETHER,
      relayerFee: 0n,
      refund: 0n,
      moorFee: 0n,
      feeLaneMoorFee: 0n,
      token: 0n,
    },
  });
  const usdcNotes = depositUsdcSplit.spendable;
  const ethNotes = depositEthSplit.spendable;
  const swapRelayerFee = 10n ** 15n;
  const relayedFee = (note: SpendInput, label: string) => ({
    relayerFee: swapRelayerFee,
    feeInput: note,
    feeOutput: output(
      `${label}/fee`,
      note.note.value - swapRelayerFee - moorFeeOnTop(swapRelayerFee),
      alice,
      40n,
    ),
  });

  // USDC to DAI, one hop, relayed. E = 300,000,250 puts the 0.20% fee on a half: 600,000.5 -> 600,001. The reference
  // rate is 1 USDC = 1 DAI (1e6 base units to 1e18): 299,400,249 USDC units give 299.400249 DAI against minOut 299.
  const swapUsdcDai = buildSwap({
    name: 'relayed swap USDC to DAI, one hop',
    sender: RELAYER_ADDRESS,
    tokenIn: addressInt(USDC),
    tokenOut: addressInt(DAI),
    assetIn: USDC_ASSET,
    assetOut: DAI_ASSET,
    path: encodeV3Path([addressInt(USDC), addressInt(DAI)], [100]),
    entered: 300_000_250n,
    mainInputs: [usdcNotes[0]!, dummy('s0/b', USDC_ASSET, alice.key)],
    mainOutputs: [
      output('s0/0', 400_000_000n - 300_000_250n, alice, 41n),
      output('s0/1', 99n * ETHER, alice, 42n, 'out'),
      output('s0/2', 200n * ETHER, bob, 43n, 'out'),
    ],
    ...relayedFee(ethNotes[0]!, 's0'),
    surplusOwner: alice,
    surplusDiversifier: 44n,
    referenceAmountOut: 299_400_249n * 10n ** 12n,
  });
  if (swapFeeOf(300_000_250n) !== 600_001n) throw new Error('the swap fee half-up case moved');

  // Native coin in: wrapped to WETH for the router. The relayer fee still comes from the fee lane with its 0.10% fee
  // (ADR-0030 P6). Reference rate 1 ETH = 2,000 USDC: 0.1996 ETH gives 399.2 USDC against minOut 390.
  const swapEthUsdc = buildSwap({
    name: 'relayed swap ETH to USDC, native input',
    sender: RELAYER_ADDRESS,
    tokenIn: 0n,
    tokenOut: addressInt(USDC),
    assetIn: NATIVE,
    assetOut: USDC_ASSET,
    path: encodeV3Path([addressInt(WETH), addressInt(USDC)], [500]),
    entered: ETHER / 5n,
    mainInputs: [ethNotes[1]!, dummy('s1/b', NATIVE, alice.key)],
    mainOutputs: [
      output('s1/0', ETHER / 4n - ETHER / 5n, alice, 45n),
      output('s1/1', 290_000_000n, alice, 46n, 'out'),
      output('s1/2', 100_000_000n, bob, 47n, 'out'),
    ],
    ...relayedFee(ethNotes[2]!, 's1'),
    surplusOwner: alice,
    surplusDiversifier: 48n,
    referenceAmountOut: 399_200_000n,
  });

  // Native coin out: the router pays WETH to the native vault, which unwraps it. 199.6 USDC gives 0.0998 ETH.
  const swapUsdcEth = buildSwap({
    name: 'relayed swap USDC to ETH, native output',
    sender: RELAYER_ADDRESS,
    tokenIn: addressInt(USDC),
    tokenOut: 0n,
    assetIn: USDC_ASSET,
    assetOut: NATIVE,
    path: encodeV3Path([addressInt(USDC), addressInt(WETH)], [500]),
    entered: 200_000_000n,
    mainInputs: [usdcNotes[1]!, dummy('s2/b', USDC_ASSET, alice.key)],
    mainOutputs: [
      output('s2/0', 100_000_000n, alice, 49n),
      output('s2/1', (ETHER * 9n) / 100n, alice, 50n, 'out'),
    ],
    ...relayedFee(ethNotes[3]!, 's2'),
    surplusOwner: alice,
    surplusDiversifier: 51n,
    referenceAmountOut: (ETHER * 998n) / 10_000n,
  });

  // Two hops, USDC -> WETH -> DAI, submitted by Alice herself: no relayer fee, so no fee-lane MOOR fee.
  const swapMultiHop = buildSwap({
    name: 'self-submitted swap USDC to DAI, two hops',
    sender: ALICE_ADDRESS,
    tokenIn: addressInt(USDC),
    tokenOut: addressInt(DAI),
    assetIn: USDC_ASSET,
    assetOut: DAI_ASSET,
    path: encodeV3Path([addressInt(USDC), addressInt(WETH), addressInt(DAI)], [500, 3000]),
    entered: 100_000_000n,
    relayerFee: 0n,
    mainInputs: [usdcNotes[2]!, dummy('s3/b', USDC_ASSET, alice.key)],
    mainOutputs: [
      output('s3/0', 100_000_000n, alice, 52n),
      output('s3/1', 50n * ETHER, alice, 53n, 'out'),
      output('s3/2', 40n * ETHER, bob, 54n, 'out'),
    ],
    feeInput: dummy('s3/fee', NATIVE, alice.key),
    feeOutput: output('s3/fee', 0n, alice, 7n),
    surplusOwner: alice,
    surplusDiversifier: 55n,
    referenceAmountOut: 99_800_000n * 10n ** 12n,
  });

  return [
    depositUsdc,
    depositEth,
    relayedSend,
    selfWithdrawal,
    relayedWithdrawal,
    relayedNativeWithdrawal,
    depositUsdcSplit,
    depositEthSplit,
    swapUsdcDai,
    swapEthUsdc,
    swapUsdcEth,
    swapMultiHop,
  ];
}

function fp(value: string): string {
  return BigInt(value).toString(16).padStart(128, '0');
}

/** snarkjs proof to A | B | C in EIP-2537 encoding (G2 as x.c0 | x.c1 | y.c0 | y.c1). */
function encodeProof(proof: snarkjs.Groth16Proof): string {
  const b = proof.pi_b;
  return `0x${[
    proof.pi_a[0]!,
    proof.pi_a[1]!,
    b[0]![0]!,
    b[0]![1]!,
    b[1]![0]!,
    b[1]![1]!,
    proof.pi_c[0]!,
    proof.pi_c[1]!,
  ]
    .map(fp)
    .join('')}`;
}

function toStrings(value: unknown): unknown {
  return Array.isArray(value) ? value.map(toStrings) : String(value);
}

const address = (x: bigint) => `0x${x.toString(16).padStart(40, '0')}`;

const circuit = await compileCircuit(
  join(CIRCUITS_DIR, 'main', 'joinsplit_32.circom'),
  join(BUILD_DIR, 'contracts', 'joinsplit_32'),
);
const ptau = await unsafeTestPtau(POWER);
// newZKey adds no randomness, so the same r1cs and ptau always give the same key and the same verifier. The cached key
// is named after its r1cs, so a changed circuit never reuses a stale key.
const r1csId = createHash('sha256').update(readFileSync(circuit.r1cs)).digest('hex').slice(0, 16);
const zkey = join(UNSAFE_DIR, `joinsplit_32_contracts_unsafe_test_${r1csId}.zkey`);
if (!existsSync(zkey)) await snarkjs.zKey.newZKey(circuit.r1cs, ptau, zkey);
const vk = (await snarkjs.zKey.exportVerificationKey(zkey)) as VerificationKeyJson;

writeSolidity(
  join(CONTRACTS_SRC, 'verifiers', `${VERIFIER_NAME}.sol`),
  renderVerifier(vk, {
    contractName: VERIFIER_NAME,
    unsafeTestKeys: true,
    source: 'packages/contracts/test/fixtures/joinsplit-vk-unsafe-test.json',
  }),
);
await writeFormatted(join(CONTRACTS_FIXTURES, 'joinsplit-vk-unsafe-test.json'), JSON.stringify(vk));

const transactions = [];
for (const tx of scenarios()) {
  process.stdout.write(`proving: ${tx.name}\n`);
  const input = Object.fromEntries(
    Object.entries(tx.witness.input).map(([k, v]) => [k, toStrings(v)]),
  );
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, circuit.wasm, zkey);
  if (publicSignals.join() !== tx.witness.publicSignals.map(String).join())
    throw new Error('public signals differ');
  if (!(await snarkjs.groth16.verify(vk, publicSignals, proof)))
    throw new Error(`${tx.name}: proof does not verify`);
  const { ext } = tx;
  transactions.push({
    name: tx.name,
    sender: tx.sender,
    value: tx.value.toString(),
    proof: encodeProof(proof),
    root: hex32(tx.witness.publicSignals[0]!),
    nullifiers: tx.witness.nullifiers.map(hex32),
    commitments: tx.witness.commitments.map(hex32),
    extData: {
      recipient: address(ext.recipient),
      relayer: address(ext.relayer),
      extAmount: ext.extAmount.toString(),
      relayerFee: ext.relayerFee.toString(),
      refund: ext.refund.toString(),
      moorFee: ext.moorFee.toString(),
      feeLaneMoorFee: ext.feeLaneMoorFee.toString(),
      deadline: ext.deadline.toString(),
      token: address(ext.token),
      ciphertextHashes: ext.ciphertextHashes.map(hex32),
      swapDataHash: hex32(ext.swapDataHash),
    },
    ciphertexts: tx.ciphertexts.map(hexBytes),
    ...(tx.swap && {
      swap: {
        tokenOut: address(tx.swap.data.tokenOut),
        minOut: tx.swap.data.minOut.toString(),
        path: hexBytes(tx.swap.data.path),
        surplusP: hex32(tx.swap.data.surplusP),
        surplusCiphertextHash: hex32(tx.swap.data.surplusCiphertextHash),
        surplusCiphertext: hexBytes(tx.swap.surplusCiphertext),
        referenceAmountOut: tx.swap.referenceAmountOut.toString(),
        surplusCommitment: hex32(tx.swap.surplusCommitment),
      },
    }),
    publicSignals: tx.witness.publicSignals.map(hex32),
    firstLeafIndex: tx.firstLeafIndex,
    rootAfter: hex32(tx.rootAfter),
  });
}

await writeFormatted(
  join(CONTRACTS_FIXTURES, 'pool-transactions.json'),
  JSON.stringify({
    description:
      'UNSAFE TEST KEYS. Real Groth16 proofs of JoinSplit(32) against the UNSAFE test verifier, for the forge tests only. Regenerate with `pnpm --filter @moor/circuits sol:fixtures`.',
    chainId: CHAIN_ID.toString(),
    pool: POOL,
    usdc: USDC,
    dai: DAI,
    weth: WETH,
    alice: ALICE_ADDRESS,
    relayer: RELAYER_ADDRESS,
    recipient: RECIPIENT_ADDRESS,
    domain: hex32(DOMAIN),
    nativeAssetId: hex32(NATIVE),
    usdcAssetId: hex32(USDC_ASSET),
    daiAssetId: hex32(DAI_ASSET),
    transactions,
  }),
);

await (await snarkjs.curves.getCurveFromName('bls12381')).terminate();
