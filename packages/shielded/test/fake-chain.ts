import { decodeFunctionData, getAddress, hexToBytes } from 'viem';

import {
  BLS12_381_R,
  IncrementalMerkleTree,
  domainValue,
  nativeAssetId,
  noteCommitment,
  outputRho,
  publicSignalsOf,
} from '@moor/circuits';
import { poolAbi } from '@moor/contracts';

import { encryptNote, evmChain, newPaymentAddress, tokenAssetId } from '../src/index';
import type {
  PoolContext,
  PoolEvent,
  PoolEventSource,
  PreparedTransaction,
  Prover,
  ViewingKeys,
} from '../src/index';

export const chain = evmChain(31337n);
export const POOL = getAddress('0x00000000000000000000000000000000000000aa');
export const USDC = getAddress('0x00000000000000000000000000000000000000cc');
export const domain = domainValue(1, 31337n, new Uint8Array(32).fill(1));
export const feeAsset = nativeAssetId(1, 31337n);
export const usdcAsset = tokenAssetId(chain, USDC);
export const poolContext: PoolContext = { address: POOL, chain, domain, feeAsset };

/** Proves nothing: returns the witness's public signals, so the builder's own checks and encoding run. */
export const stubProver: Prover = {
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

const randomField = () =>
  BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`) %
  BLS12_381_R;

/**
 * A pool that logs what Pool.transact would: three nullifiers then three commitments per transaction, one block each.
 * `fund` mints notes out of thin air; `include` lands a PreparedTransaction exactly as built.
 */
export class FakeChain implements PoolEventSource {
  readonly log: PoolEvent[] = [];
  readonly tree = new IncrementalMerkleTree();
  block = 10n;
  /** eth_getLogs-style calls served, with their ranges. */
  readonly requests: [bigint, bigint][] = [];
  /** Every call the scanner made, in order, as a wallet's RPC provider would see it. */
  readonly calls: string[] = [];
  private readonly roots = new Set<bigint>();

  fund(keys: ViewingKeys, notes: [bigint, bigint][]): void {
    for (let i = 0; i < notes.length; i += 3) {
      const nullifiers: [bigint, bigint, bigint] = [randomField(), randomField(), randomField()];
      const outputs = notes.slice(i, i + 3);
      while (outputs.length < 3) outputs.push([0n, feeAsset]);
      const ciphertexts: Uint8Array[] = [];
      const commitments = outputs.map(([value, assetId], j) => {
        const to = newPaymentAddress(keys);
        const note = {
          value,
          assetId,
          owner: to.ownerD,
          rho: outputRho(nullifiers, j),
          rseed: crypto.getRandomValues(new Uint8Array(32)),
        };
        ciphertexts.push(encryptNote({ note, recipient: to, domain, ovk: new Uint8Array(32) }));
        return noteCommitment(domain, note);
      });
      this.append(nullifiers, commitments, ciphertexts);
    }
  }

  include(tx: PreparedTransaction): void {
    const { args } = decodeFunctionData({ abi: poolAbi, data: tx.data });
    const [proof, , ciphertexts] = args as unknown as [
      { nullifiers: readonly bigint[]; commitments: readonly bigint[] },
      unknown,
      readonly `0x${string}`[],
    ];
    this.append(
      proof.nullifiers,
      proof.commitments,
      ciphertexts.map((c) => hexToBytes(c)),
    );
  }

  private append(
    nullifiers: readonly bigint[],
    commitments: readonly bigint[],
    ciphertexts: Uint8Array[],
  ): void {
    this.block += 1n;
    const blockTimestamp = FakeChain.timeOf(this.block);
    let logIndex = 0;
    for (const nullifier of nullifiers) {
      this.log.push({
        type: 'nullifier',
        blockNumber: this.block,
        blockTimestamp,
        logIndex: logIndex++,
        nullifier,
      });
    }
    commitments.forEach((commitment, j) => {
      this.log.push({
        type: 'commitment',
        blockNumber: this.block,
        blockTimestamp,
        logIndex: logIndex++,
        leafIndex: this.tree.insert(commitment),
        commitment,
        ciphertext: ciphertexts[j]!,
      });
    });
    this.roots.add(this.tree.root);
  }

  static timeOf(blockNumber: bigint): bigint {
    return 1_700_000_000n + blockNumber * 2n;
  }

  latestBlock(): Promise<bigint> {
    this.calls.push('latestBlock');
    return Promise.resolve(this.block);
  }

  events(fromBlock: bigint, toBlock: bigint): Promise<PoolEvent[]> {
    this.requests.push([fromBlock, toBlock]);
    this.calls.push(`events ${fromBlock}-${toBlock}`);
    return Promise.resolve(
      this.log.filter((e) => e.blockNumber >= fromBlock && e.blockNumber <= toBlock),
    );
  }

  isKnownRoot(root: bigint): Promise<boolean> {
    this.calls.push('isKnownRoot');
    return Promise.resolve(this.roots.has(root));
  }
}
