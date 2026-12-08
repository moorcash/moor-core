import { z } from 'zod';

/** Chain families MOOR plans to support. The MVP is EVM only; Solana follows in a later phase (ADR-0004). */
export const chainFamilySchema = z.enum(['evm', 'solana']);
export type ChainFamily = z.infer<typeof chainFamilySchema>;

/** True when the number after "eip155:" survives a round trip through a JS number (wallets report it as one). */
export function hasSafeEvmChainNumber(id: string): boolean {
  const digits = /^eip155:(\d+)/.exec(id)?.[1];
  return digits !== undefined && Number.isSafeInteger(Number(digits));
}

const UNSAFE_CHAIN_NUMBER = 'EVM chain id is larger than the largest safe integer';

/** CAIP-2 identifier for an EVM chain, e.g. "eip155:4663". */
export const evmChainIdSchema = z
  .string()
  .regex(/^eip155:[1-9]\d{0,15}$/, 'Expected a CAIP-2 EVM chain id such as "eip155:4663"')
  .refine(hasSafeEvmChainNumber, UNSAFE_CHAIN_NUMBER);
export type EvmChainId = z.infer<typeof evmChainIdSchema>;

export const chainIdSchema = evmChainIdSchema;
export type ChainId = EvmChainId;

export const chainSchema = z.strictObject({
  id: chainIdSchema,
  family: z.literal('evm'),
  /** The numeric EIP-155 chain id, as wallets report it. */
  evmChainId: z.number().int().positive(),
  name: z.string().min(1),
  /** Symbol of the gas asset. Users always pay network gas in it themselves (ADR-0006). */
  nativeSymbol: z.string().min(1).max(16),
  nativeDecimals: z.number().int().min(0).max(36),
  /** "local" chains exist only on a developer machine. */
  environment: z.enum(['mainnet', 'local']),
});
export type Chain = z.infer<typeof chainSchema>;

export function toEvmChainId(evmChainId: number): EvmChainId {
  return evmChainIdSchema.parse(`eip155:${evmChainId}`);
}

export function evmChainNumber(id: EvmChainId): number {
  return Number(evmChainIdSchema.parse(id).slice('eip155:'.length));
}

/**
 * Chains the code knows about. RPC endpoints are deployment configuration and deliberately not listed here.
 * Robinhood Chain facts come from docs/security/assumptions.md in the documentation repository.
 */
export const CHAINS = {
  robinhood: {
    id: 'eip155:4663',
    family: 'evm',
    evmChainId: 4663,
    name: 'Robinhood Chain',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    environment: 'mainnet',
  },
  anvil: {
    id: 'eip155:31337',
    family: 'evm',
    evmChainId: 31337,
    name: 'Anvil (local)',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    environment: 'local',
  },
} as const satisfies Record<string, Chain>;

export type KnownChainKey = keyof typeof CHAINS;

export function findChain(id: string): Chain | undefined {
  return Object.values(CHAINS).find((chain) => chain.id === id);
}
