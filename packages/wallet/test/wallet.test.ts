import { MockNotAllowedError } from '@moor/shared';
import type { EIP1193Provider } from 'viem';
import { describe, expect, it } from 'vitest';

import {
  InjectedAdapter,
  MOCK_ACCOUNT_ADDRESS,
  MOCK_ASSETS,
  MemoryKeyManager,
  MockWalletAdapter,
  WalletError,
} from '../src/index';

type Handler = (...args: never[]) => void;

/** Minimal EIP-1193 provider: answers from a table and records calls and listeners. */
type Answer = { value: unknown } | { fn: (params: unknown) => unknown };

function fakeProvider(table: Record<string, unknown>) {
  const answers: Record<string, Answer> = Object.fromEntries(
    Object.entries(table).map(([method, answer]) => [
      method,
      typeof answer === 'function'
        ? { fn: answer as (params: unknown) => unknown }
        : { value: answer },
    ]),
  );
  const calls: { method: string; params: unknown }[] = [];
  const listeners = new Map<string, Set<Handler>>();
  const provider = {
    request({ method, params }: { method: string; params?: unknown }) {
      calls.push({ method, params });
      const answer = answers[method];
      if (answer === undefined) return Promise.reject(new Error(`unexpected ${method}`));
      try {
        return Promise.resolve('fn' in answer ? answer.fn(params) : answer.value);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    on(event: string, handler: Handler) {
      (listeners.get(event) ?? listeners.set(event, new Set()).get(event))?.add(handler);
    },
    removeListener(event: string, handler: Handler) {
      listeners.get(event)?.delete(handler);
    },
  };
  const emit = (event: string, ...args: unknown[]) => {
    for (const handler of listeners.get(event) ?? [])
      (handler as (...a: unknown[]) => void)(...args);
  };
  return { provider: provider as unknown as EIP1193Provider, calls, listeners, emit };
}

const rejectWith = (code: number) => () => {
  throw Object.assign(new Error('provider error'), { code });
};

describe('InjectedAdapter', () => {
  it('reports unavailable without an injected provider', async () => {
    const adapter = new InjectedAdapter(() => undefined);
    expect(adapter.isAvailable()).toBe(false);
    await expect(adapter.connect()).rejects.toMatchObject({ code: 'NO_PROVIDER' });
  });

  it('connects and normalises the address and chain id', async () => {
    const { provider } = fakeProvider({
      eth_requestAccounts: ['0x000000000000000000000000000000000000dead'],
      eth_chainId: '0x1237',
    });
    const account = await new InjectedAdapter(() => provider).connect();
    expect(account).toEqual({
      adapterId: 'injected',
      address: MOCK_ACCOUNT_ADDRESS,
      chainId: 'eip155:4663',
    });
  });

  it('maps a user rejection to USER_REJECTED', async () => {
    const { provider } = fakeProvider({ eth_requestAccounts: rejectWith(4001) });
    const error = await new InjectedAdapter(() => provider).connect().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalletError);
    expect(error).toMatchObject({ code: 'USER_REJECTED' });
  });

  it('switches chain with a hex chain id and reports unknown chains', async () => {
    let chain = '0x1';
    const { provider, calls } = fakeProvider({
      eth_requestAccounts: ['0x000000000000000000000000000000000000dead'],
      eth_chainId: () => chain,
      wallet_switchEthereumChain: (params: unknown) => {
        const [{ chainId }] = params as [{ chainId: string }];
        if (chainId === '0x7a69') chain = chainId;
        else throw Object.assign(new Error('unknown'), { code: 4902 });
        return null;
      },
    });
    const adapter = new InjectedAdapter(() => provider);
    await expect(adapter.switchChain('eip155:31337')).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
    await adapter.connect();
    await expect(adapter.switchChain('eip155:31337')).resolves.toMatchObject({
      chainId: 'eip155:31337',
    });
    expect(calls.find((c) => c.method === 'wallet_switchEthereumChain')?.params).toEqual([
      { chainId: '0x7a69' },
    ]);
    await expect(adapter.switchChain('eip155:4663')).rejects.toMatchObject({
      code: 'UNKNOWN_CHAIN',
    });
  });

  it('signs a message with personal_sign from the connected address', async () => {
    const { provider, calls } = fakeProvider({
      eth_requestAccounts: ['0x000000000000000000000000000000000000dead'],
      eth_chainId: '0x1237',
      personal_sign: '0xsig',
    });
    const adapter = new InjectedAdapter(() => provider);
    await adapter.connect();
    await expect(adapter.signMessage('hi')).resolves.toBe('0xsig');
    expect(calls.at(-1)?.params).toEqual(['0x6869', MOCK_ACCOUNT_ADDRESS]);
  });

  it('reads the native public balance and never reports a shielded one', async () => {
    const { provider } = fakeProvider({
      eth_requestAccounts: ['0x000000000000000000000000000000000000dead'],
      eth_chainId: '0x1237',
      eth_getBalance: '0xde0b6b3a7640000',
    });
    const adapter = new InjectedAdapter(() => provider);
    const balances = await adapter.getBalances(await adapter.connect());
    expect(balances.public).toHaveLength(1);
    expect(balances.public[0]).toMatchObject({
      source: 'public-chain',
      amount: '1000000000000000000',
      mock: false,
    });
    expect(balances.public[0]?.asset.id).toBe('eip155:4663/native');
    expect(balances.shieldedPreview).toEqual([]);
  });

  it('follows account and chain changes and unsubscribes cleanly', async () => {
    const { provider, emit, listeners } = fakeProvider({
      eth_requestAccounts: ['0x000000000000000000000000000000000000dead'],
      eth_chainId: '0x1237',
    });
    const adapter = new InjectedAdapter(() => provider);
    await adapter.connect();
    const seen: (string | null)[] = [];
    const unsubscribe = adapter.onChange((account) => seen.push(account?.chainId ?? null));
    emit('chainChanged', '0x7a69');
    emit('accountsChanged', []);
    expect(seen).toEqual(['eip155:31337', null]);
    unsubscribe();
    expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
  });

  it('drops the account instead of throwing when the provider reports an unreadable chain id', async () => {
    const { provider, emit } = fakeProvider({
      eth_requestAccounts: ['0x000000000000000000000000000000000000dead'],
      eth_chainId: '0x1237',
    });
    const adapter = new InjectedAdapter(() => provider);
    await adapter.connect();
    const seen: (string | null)[] = [];
    adapter.onChange((account) => seen.push(account?.chainId ?? null));
    expect(() => emit('chainChanged', 'not-a-chain')).not.toThrow();
    expect(seen).toEqual([null]);
  });
});

describe('MockWalletAdapter', () => {
  it('refuses to run in a production build', () => {
    expect(() => new MockWalletAdapter('production')).toThrow(MockNotAllowedError);
  });

  it('keeps public and preview shielded balances apart, all marked mock', async () => {
    const adapter = new MockWalletAdapter('preview');
    const balances = await adapter.getBalances(await adapter.connect());
    expect(balances.public.map((b) => b.asset.symbol)).toEqual(['ETH', 'TUSD']);
    expect(balances.public.every((b) => b.source === 'public-chain' && b.mock)).toBe(true);
    expect(balances.shieldedPreview).toEqual([
      expect.objectContaining({ source: 'preview-shielded', private: false, mock: true }),
    ]);
  });

  it('returns history for the connected chain only', async () => {
    const adapter = new MockWalletAdapter('preview');
    const account = await adapter.connect();
    expect((await adapter.getHistory(account)).map((tx) => tx.assetId)).toEqual([
      MOCK_ASSETS.testUsd.id,
    ]);
    const switched = await adapter.switchChain('eip155:4663');
    expect(await adapter.getHistory(switched)).toEqual([]);
    expect((await adapter.getBalances(switched)).public).toEqual([]);
  });

  it('notifies listeners and rejects unknown chains', async () => {
    const adapter = new MockWalletAdapter('preview');
    const seen: (string | null)[] = [];
    adapter.onChange((account) => seen.push(account?.address ?? null));
    await adapter.connect();
    await adapter.disconnect();
    expect(seen).toEqual([MOCK_ACCOUNT_ADDRESS, null]);
    await adapter.connect();
    await expect(adapter.switchChain('eip155:1')).rejects.toMatchObject({ code: 'UNKNOWN_CHAIN' });
  });
});

describe('MemoryKeyManager', () => {
  it('refuses to run in a production build', () => {
    expect(() => new MemoryKeyManager('production')).toThrow(MockNotAllowedError);
  });

  it('signs through handles and forgets keys on wipe', async () => {
    const keys = new MemoryKeyManager('preview');
    expect(await keys.hasKeys()).toBe(false);
    const handle = await keys.createKeys();
    expect(Object.keys(handle)).toEqual(['id']);
    const message = new TextEncoder().encode('m');
    const first = await keys.sign(handle, message);
    expect(first).toHaveLength(32);
    expect(await keys.sign(handle, message)).toEqual(first);
    await keys.wipe();
    expect(await keys.hasKeys()).toBe(false);
    await expect(keys.sign(handle, message)).rejects.toThrow(/Unknown key handle/);
  });
});
