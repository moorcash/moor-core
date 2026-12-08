import { assetIdOf } from '@moor/shared';
import type { Asset, AssetId, Chain, ChainId } from '@moor/shared';

import { badRequest } from '../../errors';
import type { AssetRepository } from './repository';

export class AssetService {
  constructor(private readonly assets: AssetRepository) {}

  listChains(): Promise<Chain[]> {
    return this.assets.listChains();
  }

  list(chainId?: string): Promise<Asset[]> {
    return this.assets.list(chainId);
  }

  async requireChain(chainId: ChainId): Promise<Chain> {
    const chain = (await this.assets.listChains()).find((candidate) => candidate.id === chainId);
    if (!chain) {
      throw badRequest('UNSUPPORTED_CHAIN', 'This chain is not supported.');
    }
    return chain;
  }

  /** Resolves an allowlisted asset on the given chain. Error messages never repeat the input. */
  async require(chainId: ChainId, assetId: AssetId): Promise<Asset> {
    await this.requireChain(chainId);
    const asset = await this.assets.get(assetId);
    if (asset?.chainId !== chainId) {
      throw badRequest('UNSUPPORTED_ASSET', 'This asset is not on the allowlist for this chain.');
    }
    return asset;
  }

  /** The chain's gas asset, in which users pay network gas themselves (ADR-0006). */
  requireNative(chainId: ChainId): Promise<Asset> {
    return this.require(chainId, assetIdOf(chainId, 'native'));
  }
}
