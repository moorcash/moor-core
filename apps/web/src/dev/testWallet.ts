import { createWalletClient, defineChain, http, type Hex, type TypedDataDefinition } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { LocalChain } from '../lib/localChain';

/**
 * Dev only, loaded through a dynamic import behind import.meta.env.DEV, so production builds never contain it.
 * Anvil's first three default accounts: public test keys that every `anvil` start prints. Never fund them anywhere
 * real. A third account lets a swap pay two people other than the sender.
 */
const ANVIL_KEYS: readonly Hex[] = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
];

type Listener = (...args: unknown[]) => void;
type TxRequest = { to?: Hex; data?: Hex; value?: Hex; gas?: Hex };

export type TestWallet = ReturnType<typeof createTestWallet>;

/** An EIP-1193 provider that signs with a local viem account and sends through the local chain's RPC. */
export function createTestWallet(chain: LocalChain) {
  const network = defineChain({
    id: chain.chainId,
    name: 'Local test chain',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [chain.rpc] } },
  });
  const wallets = ANVIL_KEYS.map((key) =>
    createWalletClient({
      account: privateKeyToAccount(key),
      chain: network,
      transport: http(chain.rpc),
    }),
  );
  const listeners = new Map<string, Set<Listener>>();
  const emit = (event: string, ...args: unknown[]) =>
    listeners.get(event)?.forEach((fn) => fn(...args));
  let current = 0;
  const active = () => {
    const wallet = wallets[current];
    if (!wallet) throw new Error('No such test account.');
    return wallet;
  };

  const fail = (code: number, message: string) => Object.assign(new Error(message), { code });

  async function request({
    method,
    params = [],
  }: {
    method: string;
    params?: unknown[];
  }): Promise<unknown> {
    const wallet = active();
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return [wallet.account.address];
      case 'eth_chainId':
        return `0x${chain.chainId.toString(16)}`;
      case 'wallet_switchEthereumChain': {
        const wanted = parseInt((params[0] as { chainId: string }).chainId, 16);
        if (wanted !== chain.chainId)
          throw fail(4902, 'The local test wallet only knows the local test chain.');
        return null;
      }
      case 'wallet_addEthereumChain':
        throw fail(4200, 'The local test wallet only knows the local test chain.');
      case 'eth_signTypedData_v4': {
        const [, json] = params as [string, string];
        const { domain, types, primaryType, message } = JSON.parse(json) as TypedDataDefinition & {
          domain?: { chainId?: string | number };
        };
        // viem derives the domain type itself; the JSON form carries chainId as a string.
        const messageTypes = { ...types } as Record<string, unknown>;
        delete messageTypes.EIP712Domain;
        return wallet.account.signTypedData({
          domain: {
            ...domain,
            ...(domain?.chainId !== undefined ? { chainId: BigInt(domain.chainId) } : {}),
          },
          types: messageTypes,
          primaryType,
          message,
        } as TypedDataDefinition);
      }
      case 'personal_sign':
        return wallet.account.signMessage({ message: { raw: (params as [Hex])[0] } });
      case 'eth_sendTransaction': {
        const tx = (params as [TxRequest])[0];
        return wallet.sendTransaction({
          to: tx.to,
          data: tx.data,
          value: tx.value ? BigInt(tx.value) : 0n,
          ...(tx.gas ? { gas: BigInt(tx.gas) } : {}),
        });
      }
      default:
        return wallet.request({ method, params } as never);
    }
  }

  return {
    isMoorTestWallet: true as const,
    request,
    on: (event: string, fn: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    removeListener: (event: string, fn: Listener) => {
      listeners.get(event)?.delete(fn);
    },
    get accountIndex() {
      return current;
    },
    address: (i: number) => wallets[i]?.account.address,
    /** Stands in for picking another account in a real wallet: the app hears accountsChanged as it would from one. */
    switchAccount(i: number) {
      if (i === current || !wallets[i]) return;
      current = i;
      emit('accountsChanged', [active().account.address]);
    },
  };
}
