import { CHAINS, assetIdOf } from '@moor/shared';
import type { Asset, AssetId, Chain, EvmAddress } from '@moor/shared';

/** Chains and assets the API accepts. Production data will come from reviewed configuration, not from code. */
export interface AssetRepository {
  listChains(): Promise<Chain[]>;
  list(chainId?: string): Promise<Asset[]>;
  get(assetId: AssetId): Promise<Asset | null>;
}

const anvil = CHAINS.anvil;

function mockToken(address: EvmAddress, symbol: string, name: string, decimals: number): Asset {
  return {
    id: assetIdOf(anvil.id, address),
    chainId: anvil.id,
    address,
    symbol,
    name,
    decimals,
    issuerCanFreeze: false,
    mock: true,
  };
}

/**
 * MOCK_NOT_PRIVATE allowlist on the local Anvil chain only. Robinhood Chain is not listed: its allowlist needs a
 * review of each token (plain ERC-20, freeze powers disclosed) and comes from configuration. The token addresses
 * are placeholders with no contract behind them.
 */
export const MOCK_CHAINS: readonly Chain[] = [anvil];

export const MOCK_ASSETS: readonly Asset[] = [
  {
    id: assetIdOf(anvil.id, 'native'),
    chainId: anvil.id,
    address: 'native',
    symbol: anvil.nativeSymbol,
    name: 'Ether (local)',
    decimals: anvil.nativeDecimals,
    issuerCanFreeze: false,
    mock: true,
  },
  mockToken('0x1000000000000000000000000000000000000001', 'mUSD', 'Mock USD', 6),
  mockToken('0x1000000000000000000000000000000000000002', 'mBTC', 'Mock BTC', 8),
];

export class InMemoryAssetRepository implements AssetRepository {
  constructor(
    private readonly chains: readonly Chain[] = MOCK_CHAINS,
    private readonly assets: readonly Asset[] = MOCK_ASSETS,
  ) {}

  listChains(): Promise<Chain[]> {
    return Promise.resolve([...this.chains]);
  }

  list(chainId?: string): Promise<Asset[]> {
    return Promise.resolve(
      this.assets.filter((asset) => chainId === undefined || asset.chainId === chainId),
    );
  }

  get(assetId: AssetId): Promise<Asset | null> {
    return Promise.resolve(this.assets.find((asset) => asset.id === assetId) ?? null);
  }
}
