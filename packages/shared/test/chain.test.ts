import { describe, expect, it } from 'vitest';

import {
  CHAINS,
  assetIdOf,
  assetIdSchema,
  assetSchema,
  chainSchema,
  evmChainIdSchema,
  evmChainNumber,
  findChain,
  toEvmChainId,
} from '../src/index';

describe('chains', () => {
  it('knows Robinhood Chain and the local anvil chain', () => {
    expect(CHAINS.robinhood.id).toBe('eip155:4663');
    expect(CHAINS.anvil.id).toBe('eip155:31337');
    for (const chain of Object.values(CHAINS)) {
      expect(chainSchema.parse(chain)).toEqual(chain);
      expect(evmChainNumber(chain.id)).toBe(chain.evmChainId);
    }
    expect(findChain('eip155:4663')?.name).toBe('Robinhood Chain');
    expect(findChain('eip155:1')).toBeUndefined();
  });

  it('builds and validates CAIP-2 ids', () => {
    expect(toEvmChainId(31337)).toBe('eip155:31337');
    expect(evmChainIdSchema.safeParse('eip155:9007199254740991').success).toBe(true);
    expect(evmChainIdSchema.safeParse('eip155:9007199254740993').success).toBe(false);
    expect(assetIdSchema.safeParse('eip155:9999999999999999/native').success).toBe(false);
    expect(() => toEvmChainId(0)).toThrow();
    expect(() => evmChainNumber('solana:abc')).toThrow();
  });
});

describe('assets', () => {
  const token = '0x00000000000000000000000000000000000000AA';

  it('derives lowercase CAIP-19 style ids', () => {
    expect(assetIdOf('eip155:31337', 'native')).toBe('eip155:31337/native');
    expect(assetIdOf('eip155:31337', token)).toBe(
      'eip155:31337/erc20:0x00000000000000000000000000000000000000aa',
    );
  });

  it('accepts an allowlist entry only when its id matches its chain and address', () => {
    const entry = {
      id: assetIdOf('eip155:31337', token),
      chainId: 'eip155:31337',
      address: token,
      symbol: 'TST',
      name: 'Test token',
      decimals: 6,
      issuerCanFreeze: true,
      mock: true,
    };
    expect(assetSchema.parse(entry)).toEqual(entry);
    expect(assetSchema.safeParse({ ...entry, id: 'eip155:31337/native' }).success).toBe(false);
    expect(assetSchema.safeParse({ ...entry, address: '0x1234' }).success).toBe(false);
  });
});
