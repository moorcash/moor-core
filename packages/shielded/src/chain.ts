import { CHAIN_FAMILY_EVM } from '@moor/circuits';

/**
 * Chains a MOOR address can name, and the bech32m prefix of each (proposal T3: `moor` on Base mainnet, `moort` on
 * Base Sepolia; ADR-0042: `moor` on Robinhood Chain mainnet, where MOOR launches). The chain id inside the address
 * keeps two mainnets with the same prefix apart. The local Anvil chain is a test network, so it takes the test prefix. Any other chain is refused
 * rather than given a default prefix, so a mainnet address can never be printed with the test prefix or the reverse.
 */
const ADDRESS_PREFIXES = new Map<bigint, string>([
  [4663n, 'moor'],
  [8453n, 'moor'],
  [84532n, 'moort'],
  [31337n, 'moort'],
]);

export const MAINNET_PREFIX = 'moor';
export const TESTNET_PREFIX = 'moort';

export interface ChainRef {
  chainFamily: number;
  chainId: bigint;
}

export function evmChain(chainId: bigint | number): ChainRef {
  return { chainFamily: CHAIN_FAMILY_EVM, chainId: BigInt(chainId) };
}

export function addressPrefix(chain: ChainRef): string {
  const prefix =
    chain.chainFamily === CHAIN_FAMILY_EVM ? ADDRESS_PREFIXES.get(chain.chainId) : undefined;
  if (prefix === undefined) {
    throw new RangeError(`no MOOR address prefix for chain ${chain.chainFamily}/${chain.chainId}`);
  }
  return prefix;
}
