import { poolAbi } from '@moor/contracts';
import { erc20Abi } from 'viem';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';

import type { PreparedTransaction, TransactionSubmitter } from './tx';

export class TransactionRevertedError extends Error {
  override name = 'TransactionRevertedError';
}

/**
 * Self-submission: the user's own 0x account sends Pool.transact or Pool.swap and pays the gas, so the fee lane carries dummies.
 * For a token deposit it first sets the vault's allowance to exactly the deposit. It waits for each receipt and
 * throws if a transaction reverted. The sender is public: a self-submitted send or withdrawal links that account to
 * the transaction, which only a relayer avoids.
 */
export function walletSubmitter(
  wallet: WalletClient<Transport, Chain | undefined, Account>,
  client: PublicClient,
): TransactionSubmitter {
  const confirm = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success')
      throw new TransactionRevertedError(`transaction ${hash} reverted`);
    return hash;
  };
  return {
    async submit(tx: PreparedTransaction) {
      if (tx.approval) {
        const vault: Address = await client.readContract({
          address: tx.to,
          abi: poolAbi,
          functionName: 'vaultOf',
          args: [tx.approval.token],
        });
        await confirm(
          await wallet.writeContract({
            address: tx.approval.token,
            abi: erc20Abi,
            functionName: 'approve',
            args: [vault, tx.approval.amount],
            chain: wallet.chain,
          }),
        );
      }
      return confirm(
        await wallet.sendTransaction({
          to: tx.to,
          data: tx.data,
          value: tx.value,
          chain: wallet.chain,
        }),
      );
    },
  };
}
