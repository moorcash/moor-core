import {
  assetIdOf,
  evmChainIdSchema,
  evmChainNumber,
  findChain,
  toAmount,
  toEvmChainId,
} from '@moor/shared';
import type { ChainId } from '@moor/shared';
import { getAddress, hexToBigInt, isAddress, numberToHex, stringToHex } from 'viem';
import type { Address, EIP1193Provider, Hex } from 'viem';

import { WalletError } from '../types';
import type { Balances, History, Unsubscribe, WalletAccount, WalletAdapter } from '../types';

const USER_REJECTED = 4001;
const UNRECOGNIZED_CHAIN = 4902;

function providerErrorCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'number' ? error.code : undefined;
  }
  return undefined;
}

function toWalletError(error: unknown, action: string): WalletError {
  if (error instanceof WalletError) return error;
  const code = providerErrorCode(error);
  if (code === USER_REJECTED) {
    return new WalletError('USER_REJECTED', `The request to ${action} was rejected in the wallet`, {
      cause: error,
    });
  }
  if (code === UNRECOGNIZED_CHAIN) {
    return new WalletError('UNKNOWN_CHAIN', 'The wallet does not know this chain', {
      cause: error,
    });
  }
  return new WalletError('PROVIDER_ERROR', `The wallet failed to ${action}`, { cause: error });
}

/**
 * Browser wallet over EIP-1193 (window.ethereum or an EIP-6963 provider). The wallet keeps its own keys; this
 * adapter only asks it to connect, switch chain and sign. Public balances cover the native asset only, and
 * history stays empty: private balances and history need the shielded pool and private query, which are open.
 */
export class InjectedAdapter implements WalletAdapter {
  readonly id = 'injected';
  readonly kind = 'injected' as const;
  readonly label = 'Browser wallet';
  #account: WalletAccount | null = null;

  constructor(private readonly resolveProvider: () => EIP1193Provider | undefined) {}

  isAvailable(): boolean {
    return this.resolveProvider() !== undefined;
  }

  #provider(): EIP1193Provider {
    const provider = this.resolveProvider();
    if (!provider) {
      throw new WalletError('NO_PROVIDER', 'No browser wallet found');
    }
    return provider;
  }

  #connected(): WalletAccount {
    if (!this.#account) {
      throw new WalletError('NOT_CONNECTED', 'Connect a wallet first');
    }
    return this.#account;
  }

  async #readChainId(provider: EIP1193Provider): Promise<ChainId> {
    return toEvmChainId(Number(await provider.request({ method: 'eth_chainId' })));
  }

  async connect(): Promise<WalletAccount> {
    const provider = this.#provider();
    try {
      const [first] = await provider.request({ method: 'eth_requestAccounts' });
      if (!first || !isAddress(first)) {
        throw new WalletError('NO_ACCOUNT', 'The wallet did not return an account');
      }
      this.#account = {
        adapterId: this.id,
        address: getAddress(first),
        chainId: await this.#readChainId(provider),
      };
      return this.#account;
    } catch (error) {
      throw toWalletError(error, 'connect');
    }
  }

  disconnect(): Promise<void> {
    // EIP-1193 has no standard disconnect; forgetting the account is all a dapp can do.
    this.#account = null;
    return Promise.resolve();
  }

  getAccount(): WalletAccount | null {
    return this.#account;
  }

  async accounts(): Promise<Address[]> {
    const provider = this.#provider();
    try {
      const accounts = await provider.request({ method: 'eth_accounts' });
      return accounts.filter((value) => isAddress(value)).map((value) => getAddress(value));
    } catch (error) {
      throw toWalletError(error, 'list accounts');
    }
  }

  async switchChain(chainId: ChainId): Promise<WalletAccount> {
    const account = this.#connected();
    const provider = this.#provider();
    try {
      await provider.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: numberToHex(evmChainNumber(chainId)) }],
      });
      this.#account = { ...account, chainId: await this.#readChainId(provider) };
      return this.#account;
    } catch (error) {
      throw toWalletError(error, 'switch chain');
    }
  }

  async signMessage(message: string): Promise<Hex> {
    const { address } = this.#connected();
    try {
      return await this.#provider().request({
        method: 'personal_sign',
        params: [stringToHex(message), address],
      });
    } catch (error) {
      throw toWalletError(error, 'sign the message');
    }
  }

  async getBalances(account: WalletAccount): Promise<Balances> {
    const chain = findChain(account.chainId);
    if (!chain) {
      return { public: [], shieldedPreview: [] };
    }
    try {
      const wei = await this.#provider().request({
        method: 'eth_getBalance',
        params: [account.address, 'latest'],
      });
      return {
        public: [
          {
            source: 'public-chain',
            asset: {
              id: assetIdOf(chain.id, 'native'),
              chainId: chain.id,
              address: 'native',
              symbol: chain.nativeSymbol,
              name: chain.nativeSymbol,
              decimals: chain.nativeDecimals,
              issuerCanFreeze: false,
              mock: false,
            },
            amount: toAmount(hexToBigInt(wei)),
            mock: false,
          },
        ],
        shieldedPreview: [],
      };
    } catch (error) {
      throw toWalletError(error, 'read the balance');
    }
  }

  getHistory(): Promise<History> {
    return Promise.resolve([]);
  }

  onChange(listener: (account: WalletAccount | null) => void): Unsubscribe {
    const provider = this.resolveProvider();
    if (!provider) {
      return () => undefined;
    }
    const onAccounts = (accounts: readonly Address[]) => {
      const [first] = accounts;
      if (!this.#account || !first || !isAddress(first)) {
        this.#account = null;
      } else {
        this.#account = { ...this.#account, address: getAddress(first) };
      }
      listener(this.#account);
    };
    const onChain = (chainIdHex: string) => {
      if (this.#account) {
        const chainId = evmChainIdSchema.safeParse(`eip155:${Number(chainIdHex)}`);
        // A provider reporting a chain id we cannot read is treated as a disconnect rather than thrown at the
        // provider's event loop.
        this.#account = chainId.success ? { ...this.#account, chainId: chainId.data } : null;
      }
      listener(this.#account);
    };
    const onDisconnect = () => {
      this.#account = null;
      listener(null);
    };
    provider.on('accountsChanged', onAccounts);
    provider.on('chainChanged', onChain);
    provider.on('disconnect', onDisconnect);
    return () => {
      provider.removeListener('accountsChanged', onAccounts);
      provider.removeListener('chainChanged', onChain);
      provider.removeListener('disconnect', onDisconnect);
    };
  }
}
