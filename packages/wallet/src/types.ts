import type { Amount, Asset, ChainId, Transaction } from '@moor/shared';
import type { Address, Hex } from 'viem';

export interface WalletAccount {
  readonly adapterId: string;
  readonly address: Address;
  readonly chainId: ChainId;
}

/** A balance read from the public chain state of the connected address. */
export interface PublicBalance {
  readonly source: 'public-chain';
  readonly asset: Asset;
  readonly amount: Amount;
  /** True when the figure is generated test data rather than read from a chain. */
  readonly mock: boolean;
}

/**
 * A shielded balance as Phase A can show it: generated test data with no privacy. It is a different type from
 * PublicBalance on purpose, so the two can never be added together or shown as one number.
 */
export interface PreviewShieldedBalance {
  readonly source: 'preview-shielded';
  readonly asset: Asset;
  readonly amount: Amount;
  readonly mock: true;
  readonly private: false;
}

export interface Balances {
  readonly public: readonly PublicBalance[];
  readonly shieldedPreview: readonly PreviewShieldedBalance[];
}

export type History = readonly Transaction[];

export type WalletAdapterKind = 'injected' | 'mock';

export type Unsubscribe = () => void;

export interface WalletAdapter {
  readonly id: string;
  readonly kind: WalletAdapterKind;
  readonly label: string;
  isAvailable(): boolean;
  connect(): Promise<WalletAccount>;
  disconnect(): Promise<void>;
  getAccount(): WalletAccount | null;
  /** Addresses the wallet already exposes, without prompting the user. */
  accounts(): Promise<Address[]>;
  switchChain(chainId: ChainId): Promise<WalletAccount>;
  /** Signs a plain-text message with the wallet's own key (EIP-191). MOOR never sees that key. */
  signMessage(message: string): Promise<Hex>;
  getBalances(account: WalletAccount): Promise<Balances>;
  getHistory(account: WalletAccount): Promise<History>;
  /** Called when the wallet switches account or chain, or disconnects (null). */
  onChange(listener: (account: WalletAccount | null) => void): Unsubscribe;
}

export type WalletErrorCode =
  | 'NO_PROVIDER'
  | 'NOT_CONNECTED'
  | 'NO_ACCOUNT'
  | 'USER_REJECTED'
  | 'UNKNOWN_CHAIN'
  | 'PROVIDER_ERROR';

export class WalletError extends Error {
  constructor(
    readonly code: WalletErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'WalletError';
  }
}
