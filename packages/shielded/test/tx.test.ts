import { decodeFunctionData, getAddress, keccak256, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';

import {
  BLS12_381_R,
  IncrementalMerkleTree,
  domainValue,
  extDataHash,
  nativeAssetId,
  noteCommitment,
  outputRho,
  publicSignalsOf,
  signedPublicAmount,
} from '@moor/circuits';
import { poolAbi } from '@moor/contracts';

import {
  InsufficientFundsError,
  MemoryStore,
  Scanner,
  TransactionBuilder,
  ciphertextHash,
  decryptNote,
  depositFeeOf,
  deriveShieldedKeys,
  encodeAddress,
  encryptNote,
  evmChain,
  moorFeeOf,
  newPaymentAddress,
  tokenAssetId,
} from '../src/index';
import type { PoolEvent, PoolEventSource, Prover } from '../src/index';

const chain = evmChain(31337n);
const POOL = getAddress('0x00000000000000000000000000000000000000aa');
const USDC = getAddress('0x00000000000000000000000000000000000000cc');
const domain = domainValue(1, 31337n, new Uint8Array(32).fill(1));
const feeAsset = nativeAssetId(1, 31337n);
const usdcAsset = tokenAssetId(chain, USDC);
const alice = deriveShieldedKeys(new Uint8Array(64).fill(1), chain);
const bob = deriveShieldedKeys(new Uint8Array(64).fill(2), chain);

/** Proves nothing: returns the public signals of the witness, so the builder's own checks and encoding run. */
const stubProver: Prover = {
  prove: (input) =>
    Promise.resolve({
      proof: {
        pi_a: ['1', '2'],
        pi_b: [
          ['3', '4'],
          ['5', '6'],
        ],
        pi_c: ['7', '8'],
        protocol: 'groth16',
        curve: 'bls12381',
      },
      publicSignals: publicSignalsOf(input),
    }),
};

/** Alice holds 1,000 USDC in two notes and 1 ETH. */
async function aliceScanner(): Promise<Scanner> {
  const tree = new IncrementalMerkleTree();
  const events: PoolEvent[] = [];
  const outputs: [bigint, bigint][] = [
    [600_000_000n, usdcAsset],
    [400_000_000n, usdcAsset],
    [10n ** 18n, feeAsset],
    [0n, feeAsset],
    [0n, feeAsset],
  ];
  const nullifiers: [bigint, bigint, bigint] = [1n, 2n, 3n];
  nullifiers.forEach((nullifier, logIndex) =>
    events.push({ type: 'nullifier', blockNumber: 1n, logIndex, nullifier }),
  );
  outputs.forEach(([value, assetId], j) => {
    const to = newPaymentAddress(alice);
    const note = {
      value,
      assetId,
      owner: to.ownerD,
      rho: outputRho(nullifiers, j),
      rseed: new Uint8Array(32).fill(j + 1),
      label: 0x1abe1n,
    };
    const commitment = noteCommitment(domain, note);
    events.push({
      type: 'commitment',
      blockNumber: 1n,
      logIndex: 3 + j,
      leafIndex: tree.insert(commitment),
      commitment,
      ciphertext: encryptNote({ note, recipient: to, domain, ovk: alice.ovk }),
    });
  });
  const source: PoolEventSource = {
    latestBlock: () => Promise.resolve(1n),
    events: () => Promise.resolve(events),
  };
  const scanner = await Scanner.open({
    confirmations: 0n,
    keys: alice,
    domain,
    source,
    store: new MemoryStore(),
  });
  await scanner.sync();
  return scanner;
}

async function builder() {
  const scanner = await aliceScanner();
  return new TransactionBuilder({
    keys: alice,
    pool: { address: POOL, chain, domain, feeAsset },
    scanner,
    prover: stubProver,
    now: () => 1_000n,
  });
}

function decode(data: `0x${string}`) {
  const { functionName, args } = decodeFunctionData({ abi: poolAbi, data });
  expect(functionName).toBe('transact');
  return args as unknown as [
    {
      proof: `0x${string}`;
      root: bigint;
      nullifiers: readonly bigint[];
      commitments: readonly bigint[];
    },
    {
      recipient: string;
      extAmount: bigint;
      moorFee: bigint;
      relayerFee: bigint;
      refund: bigint;
      token: string;
      deadline: bigint;
      ciphertextHashes: readonly `0x${string}`[];
    },
    readonly `0x${string}`[],
  ];
}

describe('transaction builder', () => {
  it('builds a token deposit with an approval, dummy inputs and three equal-size ciphertexts', async () => {
    const tx = await (await builder()).deposit({ token: USDC, amount: 25_000_000n });
    expect(tx.approval).toEqual({ token: USDC, amount: 25_000_000n });
    expect(tx.value).toBe(0n);
    const [txn, ext, ciphertexts] = decode(tx.data);
    expect(txn.proof).toHaveLength(2 + 1024);
    expect(ext.extAmount).toBe(25_000_000n);
    expect(ext.token).toBe(USDC);
    expect(ext.deadline).toBe(4_600n);
    expect(new Set(ciphertexts.map((c) => c.length)).size).toBe(1);
    ciphertexts.forEach((c, i) => expect(ext.ciphertextHashes[i]).toBe(keccak256(c)));
    expect(tx.spends).toHaveLength(0);
  });

  it('takes the 0.15% deposit fee from the amount entered: the sender pays E, the note holds E - fee', async () => {
    const tx = await (await builder()).deposit({ token: USDC, amount: 25_000_000n });
    expect(tx.fees.moorFee).toBe(37_500n);
    expect(tx.extData).toMatchObject({ extAmount: 25_000_000n, moorFee: 37_500n, relayerFee: 0n });
    expect(signedPublicAmount(tx.extData)).toBe(25_000_000n - 37_500n);
    expect(tx.approval?.amount).toBe(25_000_000n);
    const [, ext, ciphertexts] = decode(tx.data);
    expect(ext.moorFee).toBe(37_500n);
    const note = decryptNote(Buffer.from(ciphertexts[0]!.slice(2), 'hex'), alice, {
      domain,
      rho: outputRho(tx.nullifiers, 0),
      commitment: tx.commitments[0],
    });
    expect(note?.note.value).toBe(25_000_000n - 37_500n);
  });

  it('rounds the deposit and withdrawal fees to the nearest base unit, an exact half up', () => {
    expect(depositFeeOf(1_000_000n)).toBe(1_500n);
    expect(depositFeeOf(333n)).toBe(0n); // 0.4995
    expect(depositFeeOf(334n)).toBe(1n); // 0.501
    expect(depositFeeOf(1_000n)).toBe(2n); // 1.5, half up
    expect(depositFeeOf(3_000n)).toBe(5n); // 4.5, half up
    expect(moorFeeOf(1_000n)).toBe(2n);
    expect(moorFeeOf(10n ** 30n)).toBe(15n * 10n ** 26n);
    expect(() => depositFeeOf(-1n)).toThrow(RangeError);
  });

  it('builds a native deposit with msg.value', async () => {
    const tx = await (await builder()).deposit({ token: zeroAddress, amount: 10n ** 17n });
    expect(tx.value).toBe(10n ** 17n);
    expect(tx.approval).toBeUndefined();
  });

  it('sends to a MOOR address with change to self, no fee and no token in ExtData', async () => {
    const b = await builder();
    const to = encodeAddress(newPaymentAddress(bob));
    const tx = await b.send({ to, token: USDC, amount: 650_000_000n });
    expect(tx.spends.map((n) => n.note.value)).toEqual([600_000_000n, 400_000_000n]);
    expect(tx.extData).toMatchObject({
      extAmount: 0n,
      token: 0n,
      moorFee: 0n,
      recipient: 0n,
    });
    const [, , ciphertexts] = decode(tx.data);
    const rho = (j: number) => outputRho(tx.nullifiers, j);
    const toBob = decryptNote(Buffer.from(ciphertexts[0]!.slice(2), 'hex'), bob, {
      domain,
      rho: rho(0),
      commitment: tx.commitments[0],
    });
    expect(toBob?.note.value).toBe(650_000_000n);
    const change = decryptNote(Buffer.from(ciphertexts[1]!.slice(2), 'hex'), alice, {
      domain,
      rho: rho(1),
      commitment: tx.commitments[1],
    });
    expect(change?.note.value).toBe(350_000_000n);
    expect(extDataHash(tx.extData)).toBeLessThan(BLS12_381_R);
  });

  it('uses one note when the largest covers the amount', async () => {
    const tx = await (
      await builder()
    ).send({ to: newPaymentAddress(bob), token: USDC, amount: 500_000_000n });
    expect(tx.spends.map((n) => n.note.value)).toEqual([600_000_000n]);
  });

  it('withdraws the amount entered minus 0.15%, with the fee bound in ExtData', async () => {
    const recipient = getAddress('0x00000000000000000000000000000000000000ee');
    const tx = await (await builder()).withdraw({ recipient, token: USDC, amount: 100_000_500n });
    expect(tx.fees.moorFee).toBe(moorFeeOf(100_000_500n));
    expect(tx.fees.moorFee).toBe(150_001n);
    expect(tx.extData.extAmount).toBe(-(100_000_500n - 150_001n));
    expect(tx.extData.recipient).toBe(BigInt(recipient));
    const [, ext] = decode(tx.data);
    expect(ext.recipient).toBe(recipient);
  });

  it('pays a relayer fee from a native fee-lane note when relay terms are given', async () => {
    const tx = await (
      await builder()
    ).send({
      to: newPaymentAddress(bob),
      token: USDC,
      amount: 1n,
      relay: { relayerFee: 2n * 10n ** 15n },
    });
    expect(tx.fees.relayerFee).toBe(2n * 10n ** 15n);
    // No MOOR fee on the relayer fee (ADR-0033 F1): the fee lane pays exactly the relayer fee.
    expect(tx.spends.map((n) => n.note.assetId)).toEqual([usdcAsset, feeAsset]);
  });

  it('refuses amounts the notes cannot cover', async () => {
    const b = await builder();
    await expect(
      b.send({ to: newPaymentAddress(bob), token: USDC, amount: 1_000_000_001n }),
    ).rejects.toThrow(InsufficientFundsError);
    await expect(
      b.withdraw({ recipient: POOL, token: zeroAddress, amount: 2n * 10n ** 18n }),
    ).rejects.toThrow(/insufficient/);
  });

  it('refuses an address for another chain', async () => {
    const other = deriveShieldedKeys(new Uint8Array(64).fill(2), evmChain(84532n));
    await expect(
      (await builder()).send({
        to: encodeAddress(newPaymentAddress(other)),
        token: USDC,
        amount: 1n,
      }),
    ).rejects.toThrow(/for chain 84532/);
  });

  it('refuses an address object made for another chain', async () => {
    const other = newPaymentAddress(
      deriveShieldedKeys(new Uint8Array(64).fill(2), evmChain(84532n)),
    );
    await expect((await builder()).send({ to: other, token: USDC, amount: 1n })).rejects.toThrow(
      /pool's chain 31337/,
    );
  });

  it('does not pick notes held by a transaction the scanner has not seen yet', async () => {
    let now = 1_000n;
    const scanner = await aliceScanner();
    const b = new TransactionBuilder({
      keys: alice,
      pool: { address: POOL, chain, domain, feeAsset },
      scanner,
      prover: stubProver,
      now: () => now,
      validFor: 60n,
    });
    const first = await b.withdraw({ recipient: POOL, token: USDC, amount: 1n });
    const second = await b.withdraw({ recipient: POOL, token: USDC, amount: 1n });
    const firstSpent = new Set(first.spends.map((n) => n.nullifier));
    expect(second.spends.some((n) => firstSpent.has(n.nullifier))).toBe(false);

    b.release(second);
    const third = await b.withdraw({ recipient: POOL, token: USDC, amount: 1n });
    expect(third.spends.map((n) => n.nullifier)).toEqual(second.spends.map((n) => n.nullifier));

    // Past the deadline the pool refuses the first transaction, so its notes can be spent again.
    now = first.extData.deadline + 1n;
    const fourth = await b.withdraw({ recipient: POOL, token: USDC, amount: 1n });
    expect(fourth.spends.map((n) => n.nullifier)).toEqual(first.spends.map((n) => n.nullifier));
  });

  it('hashes the ciphertexts it logs', async () => {
    const tx = await (await builder()).deposit({ token: USDC, amount: 1n });
    const [, , ciphertexts] = decode(tx.data);
    expect(ciphertexts.map((c) => ciphertextHash(Buffer.from(c.slice(2), 'hex')))).toEqual([
      ...tx.extData.ciphertextHashes,
    ]);
  });
});
