import { getAddress, isAddress, zeroAddress } from 'viem';

export const shortMoor = (a: string) => `${a.slice(0, 7)}…${a.slice(-4)}`;
export const shortHex = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export type EvmAddressProblem = 'format' | 'checksum' | 'zero';

// Caught here, before the review: the pool only rejects these at the last step, after any merges have paid
// their relayer fees.
export function evmAddressProblem(a: string): EvmAddressProblem | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return 'format';
  if (!isAddress(a)) return 'checksum';
  if (getAddress(a) === zeroAddress) return 'zero';
  return null;
}

export const isEvmAddress = (a: string) => evmAddressProblem(a) === null;

export const EVM_ADDRESS_HINT: Record<EvmAddressProblem, string> = {
  format: 'A wallet address is 0x followed by 40 characters.',
  checksum: "The capital letters don't match this address's checksum. Copy it again.",
  zero: 'That is the zero address. Funds sent there are gone.',
};
