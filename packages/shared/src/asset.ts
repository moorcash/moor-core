import { z } from 'zod';

import { chainIdSchema, hasSafeEvmChainNumber } from './chain';
import type { ChainId } from './chain';

export const evmAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'Expected a 20-byte hex address');
export type EvmAddress = `0x${string}`;

/** Either an ERC-20 contract address or "native" for the chain's gas asset. */
export const assetAddressSchema = z.union([z.literal('native'), evmAddressSchema]);
export type AssetAddress = z.infer<typeof assetAddressSchema>;

/** CAIP-19 style id: "eip155:4663/erc20:0x…", or "eip155:4663/native" for the gas asset. */
export const assetIdSchema = z
  .string()
  .regex(
    /^eip155:[1-9]\d{0,15}\/(native|erc20:0x[0-9a-f]{40})$/,
    'Expected an asset id such as "eip155:4663/native" or "eip155:4663/erc20:0x…" (lowercase)',
  )
  .refine(hasSafeEvmChainNumber, 'EVM chain id is larger than the largest safe integer');
export type AssetId = z.infer<typeof assetIdSchema>;

function rawAssetId(chainId: string, address: string): string {
  return `${chainId}/${address === 'native' ? 'native' : `erc20:${address.toLowerCase()}`}`;
}

export function assetIdOf(chainId: ChainId, address: AssetAddress): AssetId {
  return assetIdSchema.parse(rawAssetId(chainId, address));
}

/**
 * One entry of the asset allowlist. Only plain assets are eligible: fee-on-transfer, rebasing, hook or
 * transfer-gated tokens are excluded, and an issuer that can freeze balances must be disclosed to users
 * (docs/security/assumptions.md, section 5).
 */
export const assetSchema = z
  .strictObject({
    id: assetIdSchema,
    chainId: chainIdSchema,
    address: assetAddressSchema,
    symbol: z.string().min(1).max(16),
    name: z.string().min(1).max(64),
    decimals: z.number().int().min(0).max(36),
    /** The issuer can freeze any address, the shielded pool included. Shown to users, never hidden. */
    issuerCanFreeze: z.boolean(),
    /** True while the entry is test data and not a reviewed allowlist entry. */
    mock: z.boolean(),
  })
  .refine((asset) => asset.id === rawAssetId(asset.chainId, asset.address), {
    message: 'Asset id must match its chain id and address',
    path: ['id'],
  });
export type Asset = z.infer<typeof assetSchema>;
