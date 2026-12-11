import { poolAbi } from '@moor/contracts';
import { getAbiItem, hexToBytes } from 'viem';
import type { Address, PublicClient } from 'viem';

import { evmChain } from './chain';
import type { PoolEvent, PoolEventSource } from './scanner';
import type { PoolContext } from './tx';

const nullifierSpent = getAbiItem({ abi: poolAbi, name: 'NullifierSpent' });
const noteCommitted = getAbiItem({ abi: poolAbi, name: 'NoteCommitted' });
const swapExecuted = getAbiItem({ abi: poolAbi, name: 'SwapExecuted' });
const surplusNoteCommitted = getAbiItem({ abi: poolAbi, name: 'SurplusNoteCommitted' });

/**
 * The pool's events over plain JSON-RPC (eth_blockNumber, eth_getLogs, one eth_call for the root check). Every
 * request has the same shape whoever is scanning: the pool address and a block range, never a key or an address.
 */
export function rpcEventSource(client: PublicClient, pool: Address): PoolEventSource {
  return {
    latestBlock: () => client.getBlockNumber({ cacheTime: 0 }),

    async events(fromBlock, toBlock) {
      const logs = await client.getLogs({
        address: pool,
        events: [nullifierSpent, swapExecuted, noteCommitted, surplusNoteCommitted],
        fromBlock,
        toBlock,
        strict: true,
      });
      return logs.map((log): PoolEvent => {
        const position = {
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
          ...(log.blockTimestamp != null && { blockTimestamp: log.blockTimestamp }),
        };
        if (log.eventName === 'NullifierSpent') {
          return { type: 'nullifier', ...position, nullifier: log.args.nullifier };
        }
        if (log.eventName === 'SwapExecuted') {
          const { tokenIn, tokenOut, amountIn, amountOut, minOut, swapFee } = log.args;
          return {
            type: 'swap',
            ...position,
            tokenIn,
            tokenOut,
            amountIn,
            amountOut,
            minOut,
            swapFee,
          };
        }
        if (log.eventName === 'SurplusNoteCommitted') {
          return {
            type: 'surplus',
            ...position,
            leafIndex: Number(log.args.leafIndex),
            commitment: log.args.commitment,
            value: log.args.value,
            assetId: log.args.assetId,
            ciphertext: hexToBytes(log.args.ciphertext),
          };
        }
        return {
          type: 'commitment',
          ...position,
          leafIndex: Number(log.args.leafIndex),
          commitment: log.args.commitment,
          ciphertext: hexToBytes(log.args.ciphertext),
        };
      });
    },

    isKnownRoot: (root) =>
      client.readContract({
        address: pool,
        abi: poolAbi,
        functionName: 'isKnownRoot',
        args: [root],
      }),
  };
}

/** Reads the deployment facts a transaction binds; the chain id is the one the pool computed its domain for. */
export async function readPoolContext(client: PublicClient, pool: Address): Promise<PoolContext> {
  const read = <N extends 'domain' | 'feeAsset' | 'deploymentChainId' | 'wrappedNative'>(
    functionName: N,
  ) => client.readContract({ address: pool, abi: poolAbi, functionName });
  const [domain, feeAsset, chainId, wrappedNative] = await Promise.all([
    read('domain'),
    read('feeAsset'),
    read('deploymentChainId'),
    read('wrappedNative'),
  ]);
  return { address: pool, chain: evmChain(chainId), domain, feeAsset, wrappedNative };
}
