import { decodeFunctionData, getAddress, hexToBytes, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';

import {
  BLS12_381_R,
  IncrementalMerkleTree,
  domainValue,
  nativeAssetId,
  noteCommitment,
  noteCommitmentFromOwner,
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
export const DAI = getAddress('0x00000000000000000000000000000000000000dd');
export const WETH = getAddress('0x00000000000000000000000000000000000000ee');
export const domain = domainValue(1, 31337n, new Uint8Array(32).fill(1));
export const feeAsset = nativeAssetId(1, 31337n);
export const usdcAsset = tokenAssetId(chain, USDC);
export const daiAsset = tokenAssetId(chain, DAI);
export const poolContext: PoolContext = {
  address: POOL,
  chain,
  domain,
  feeAsset,
  wrappedNative: WETH,
};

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

const assetOf = (token: Address) =>
  getAddress(token) === zeroAddress ? feeAsset : tokenAssetId(chain, token);

/**
 * A pool that logs what Pool.transact and Pool.swap would: three nullifiers, SwapExecuted on a swap, five commitments,
 * and the surplus note when a swap pays above minOut; one block per transaction. `fund` mints notes out of thin air;
 * `include` lands a PreparedTransaction exactly as built, a swap at `swapRate` (output per input, as a fraction).
 */
/** The deposit label of every note `fund` makes unless told otherwise. */
export const FUND_LABEL = 0x5eedn;

export class FakeChain implements PoolEventSource {
  readonly log: PoolEvent[] = [];
  readonly tree = new IncrementalMerkleTree();
  block = 10n;
  /** eth_getLogs-style calls served, with their ranges. */
  readonly requests: [bigint, bigint][] = [];
  /** Every call the scanner made, in order, as a wallet's RPC provider would see it. */
  readonly calls: string[] = [];
  private readonly roots = new Set<bigint>();
  swapRate: [bigint, bigint] = [1n, 1n];

  /**
   * Funds `keys` with notes of [value, asset_id] or [value, asset_id, label]; the label defaults to FUND_LABEL, as if
   * every note came from one deposit.
   */
  fund(keys: ViewingKeys, notes: ([bigint, bigint] | [bigint, bigint, bigint])[]): void {
    for (let i = 0; i < notes.length; i += 5) {
      const nullifiers: [bigint, bigint, bigint] = [randomField(), randomField(), randomField()];
      const outputs: ([bigint, bigint] | [bigint, bigint, bigint])[] = notes.slice(i, i + 5);
      while (outputs.length < 5) outputs.push([0n, feeAsset]);
      const ciphertexts: Uint8Array[] = [];
      const commitments = outputs.map(([value, assetId, label], j) => {
        const to = newPaymentAddress(keys);
        const note = {
          value,
          assetId,
          owner: to.ownerD,
          rho: outputRho(nullifiers, j),
          rseed: crypto.getRandomValues(new Uint8Array(32)),
          label: label ?? FUND_LABEL,
        };
        ciphertexts.push(encryptNote({ note, recipient: to, domain, ovk: new Uint8Array(32) }));
        return noteCommitment(domain, note);
      });
      this.append(nullifiers, commitments, ciphertexts);
    }
  }

  include(tx: PreparedTransaction): void {
    const { functionName, args } = decodeFunctionData({ abi: poolAbi, data: tx.data });
    if (functionName === 'swap') {
      const [proof, ext, swapData, ciphertexts, surplusCiphertext] = args;
      const amountIn = -ext.extAmount;
      const amountOut = (amountIn * this.swapRate[0]) / this.swapRate[1];
      if (amountOut < swapData.minOut) throw new Error('Too little received');
      const surplus = amountOut - swapData.minOut;
      const assetOut = assetOf(swapData.tokenOut);
      this.append(
        proof.nullifiers,
        proof.commitments,
        ciphertexts.map((c) => hexToBytes(c)),
        {
          swap: {
            tokenIn: ext.token,
            tokenOut: swapData.tokenOut,
            amountIn,
            amountOut,
            minOut: swapData.minOut,
            swapFee: ext.moorFee,
          },
          ...(surplus > 0n && {
            surplus: {
              value: surplus,
              assetId: assetOut,
              commitment: noteCommitmentFromOwner(domain, surplus, assetOut, swapData.surplusP),
              ciphertext: surplusCiphertext,
            },
          }),
        },
      );
      return;
    }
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
    swap?: {
      swap: {
        tokenIn: Address;
        tokenOut: Address;
        amountIn: bigint;
        amountOut: bigint;
        minOut: bigint;
        swapFee: bigint;
      };
      surplus?: { value: bigint; assetId: bigint; commitment: bigint; ciphertext: Hex };
    },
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
    if (swap) {
      this.log.push({
        type: 'swap',
        blockNumber: this.block,
        blockTimestamp,
        logIndex: logIndex++,
        ...swap.swap,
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
    if (swap?.surplus) {
      const { value, assetId, commitment, ciphertext } = swap.surplus;
      this.log.push({
        type: 'surplus',
        blockNumber: this.block,
        blockTimestamp,
        logIndex: logIndex++,
        leafIndex: this.tree.insert(commitment),
        commitment,
        value,
        assetId,
        ciphertext: hexToBytes(ciphertext),
      });
    }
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
