import { CHAINS, assertMockAllowed, assetIdOf, findChain } from '@moor/shared';
import type { Asset, BuildTarget, ChainId, MockPolicy } from '@moor/shared';
import { getAddress, stringToHex } from 'viem';
import type { Address, Hex } from 'viem';

import { WalletError } from '../types';
import type {
  Balances,
  History,
  PreviewShieldedBalance,
  PublicBalance,
  Unsubscribe,
  WalletAccount,
  WalletAdapter,
} from '../types';

/** MOCK_NOT_PRIVATE test data. The address has no known key; nothing here touches a chain. */
export const MOCK_ACCOUNT_ADDRESS: Address = getAddress(
  '0x000000000000000000000000000000000000dead',
);

const anvil = CHAINS.anvil;

export const MOCK_ASSETS = {
  eth: {
    id: assetIdOf(anvil.id, 'native'),
    chainId: anvil.id,
    address: 'native',
    symbol: 'ETH',
    name: 'Ether (local test)',
    decimals: 18,
    issuerCanFreeze: false,
    mock: true,
  },
  testUsd: {
    id: assetIdOf(anvil.id, '0x00000000000000000000000000000000000000aa'),
    chainId: anvil.id,
    address: '0x00000000000000000000000000000000000000aa',
    symbol: 'TUSD',
    name: 'Test dollar (mock)',
    decimals: 6,
    issuerCanFreeze: true,
    mock: true,
  },
} as const satisfies Record<string, Asset>;

export interface MockWalletFixtures {
  balances: Balances;
  history: History;
}

export const MOCK_WALLET_FIXTURES: MockWalletFixtures = {
  balances: {
    public: [
      { source: 'public-chain', asset: MOCK_ASSETS.eth, amount: '2500000000000000000', mock: true },
      { source: 'public-chain', asset: MOCK_ASSETS.testUsd, amount: '1250000000', mock: true },
    ],
    shieldedPreview: [
      {
        source: 'preview-shielded',
        asset: MOCK_ASSETS.testUsd,
        amount: '300000000',
        mock: true,
        private: false,
      },
    ],
  },
  history: [
    {
      id: 'mock-deposit-1',
      kind: 'deposit',
      state: 'confirmed',
      chainId: anvil.id,
      assetId: MOCK_ASSETS.testUsd.id,
      amount: '300000000',
      toAssetId: null,
      quoteId: null,
      history: [
        { state: 'draft', at: '2026-12-01T10:00:00.000Z' },
        { state: 'confirmed', at: '2026-12-01T10:02:00.000Z' },
      ],
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:02:00.000Z',
      mock: true,
    },
  ],
};

/** MOCK_NOT_PRIVATE wallet for previews and tests. Refuses to run in a production build. */
export class MockWalletAdapter implements WalletAdapter {
  readonly id = 'mock';
  readonly kind = 'mock' as const;
  readonly label = 'Test wallet (mock data)';
  #account: WalletAccount | null = null;
  readonly #listeners = new Set<(account: WalletAccount | null) => void>();

  constructor(
    policy: BuildTarget | MockPolicy,
    private readonly fixtures: MockWalletFixtures = MOCK_WALLET_FIXTURES,
  ) {
    assertMockAllowed(policy, 'Mock wallet adapter');
  }

  isAvailable(): boolean {
    return true;
  }

  #set(account: WalletAccount | null): WalletAccount | null {
    this.#account = account;
    for (const listener of this.#listeners) listener(account);
    return account;
  }

  connect(): Promise<WalletAccount> {
    const account = { adapterId: this.id, address: MOCK_ACCOUNT_ADDRESS, chainId: anvil.id };
    this.#set(account);
    return Promise.resolve(account);
  }

  disconnect(): Promise<void> {
    this.#set(null);
    return Promise.resolve();
  }

  getAccount(): WalletAccount | null {
    return this.#account;
  }

  accounts(): Promise<Address[]> {
    return Promise.resolve(this.#account ? [this.#account.address] : []);
  }

  switchChain(chainId: ChainId): Promise<WalletAccount> {
    if (!this.#account) {
      return Promise.reject(new WalletError('NOT_CONNECTED', 'Connect a wallet first'));
    }
    if (!findChain(chainId)) {
      return Promise.reject(new WalletError('UNKNOWN_CHAIN', `Unknown chain ${chainId}`));
    }
    const account = { ...this.#account, chainId };
    this.#set(account);
    return Promise.resolve(account);
  }

  /** Returns a fixed, labelled fake signature. It verifies against nothing. */
  signMessage(message: string): Promise<Hex> {
    if (!this.#account) {
      return Promise.reject(new WalletError('NOT_CONNECTED', 'Connect a wallet first'));
    }
    return Promise.resolve(stringToHex(`MOCK_NOT_PRIVATE signature over ${message.length} chars`));
  }

  getBalances(account: WalletAccount): Promise<Balances> {
    const onChain = <T extends PublicBalance | PreviewShieldedBalance>(items: readonly T[]) =>
      items
        .filter((item) => item.asset.chainId === account.chainId)
        .map((item) => ({ ...item, mock: true as const }));
    return Promise.resolve({
      public: onChain(this.fixtures.balances.public),
      shieldedPreview: onChain(this.fixtures.balances.shieldedPreview),
    });
  }

  getHistory(account: WalletAccount): Promise<History> {
    return Promise.resolve(
      this.fixtures.history
        .filter((tx) => tx.chainId === account.chainId)
        .map((tx) => ({ ...tx, mock: true })),
    );
  }

  onChange(listener: (account: WalletAccount | null) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
