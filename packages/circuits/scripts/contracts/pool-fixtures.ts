/**
 * UNSAFE, TEST ONLY. Builds the join-split with the UNSAFE 2^16 test powers of tau (test/unsafe-ptau.ts), writes the
 * matching verifier contract and proves a sequence of real transactions for the contract tests:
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
  ownerKey,
  signedPublicAmount,
} from '../../src/index';
import type {
  ExtData,
  JoinSplitWitness,
  Note,
  OutputSpec,
  SpendInput,
  SpendingKey,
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

interface Output {
  spec: OutputSpec;
  diversifier: bigint;
}

function output(label: string, value: bigint, owner: Account, d: bigint): Output {
  return {
    spec: { value, owner: owner.owner(d), rseed: digest(`out-rseed/${label}`) },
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
}

interface Request {
  name: string;
  sender: string;
  value?: bigint;
  key?: SpendingKey;
  assetId: bigint;
  mainInputs: [SpendInput, SpendInput];
  feeInput: SpendInput;
  mainOutputs: [Output, Output];
  feeOutput: Output;
  ext: Omit<ExtData, 'relayer' | 'deadline' | 'ciphertextHashes'>;
}

function build(request: Request): Built {
  const ciphertexts = [0, 1, 2].map((j) =>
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
    ciphertextHashes: [
      keccakInt(ciphertexts[0]!),
      keccakInt(ciphertexts[1]!),
      keccakInt(ciphertexts[2]!),
    ],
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
    mainOutputs: [request.mainOutputs[0].spec, request.mainOutputs[1].spec],
    feeOutput: request.feeOutput.spec,
    publicAmount,
    publicAsset: publicAmount === 0n ? 0n : request.assetId,
    relayerFee: ext.relayerFee,
    refund: ext.refund,
    feeLaneMoorFee: ext.feeLaneMoorFee,
    extDataHash: extDataHash(ext),
  });
  const firstLeafIndex = tree.size;
  const outputs = [...request.mainOutputs, request.feeOutput];
  const spendable = witness.outputs.map((note: Note, j) => ({
    note,
    diversifier: outputs[j]!.diversifier,
    position: tree.insert(witness.commitments[j]!),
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
  const ethNote = relayedSend.spendable[2]!;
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
  };
  const mainNote = relayedWithdrawal.spendable[2]!;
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

  return [
    depositUsdc,
    depositEth,
    relayedSend,
    selfWithdrawal,
    relayedWithdrawal,
    relayedNativeWithdrawal,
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
    },
    ciphertexts: tx.ciphertexts.map(hexBytes),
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
    alice: ALICE_ADDRESS,
    relayer: RELAYER_ADDRESS,
    recipient: RECIPIENT_ADDRESS,
    domain: hex32(DOMAIN),
    nativeAssetId: hex32(NATIVE),
    usdcAssetId: hex32(USDC_ASSET),
    transactions,
  }),
);

await (await snarkjs.curves.getCurveFromName('bls12381')).terminate();
