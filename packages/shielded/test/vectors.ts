import { keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/** A throwaway signer for known-answer vectors: the key is a public hash of a label and must never hold funds. */
export const TEST_SIGNER = privateKeyToAccount(
  keccak256(toBytes('moor/shielded/test-vector-signer')),
);
