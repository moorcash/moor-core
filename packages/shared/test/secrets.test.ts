import { describe, expect, it } from 'vitest';

import {
  MockNotAllowedError,
  SECRET_MARKER,
  SecretInPayloadError,
  assertMockAllowed,
  assertNoSecrets,
  findSecretField,
  isSecretFieldName,
} from '../src/index';

describe('secret payload guard', () => {
  it('finds key material by field name at any depth', () => {
    expect(findSecretField({ a: { viewing_key: 'x' } })).toBe('$.a.viewing_key');
    expect(findSecretField([{ ok: 1 }, { Mnemonic: 'x' }])).toBe('$[1].Mnemonic');
    expect(findSecretField({ seed: 'x' })).toBe('$.seed');
    expect(findSecretField({ privateKey: 'x' })).toBe('$.privateKey');
    expect(findSecretField({ amount: '1', seedling: 'plant' })).toBeNull();
  });

  it('refuses short key names and other names ending in "key"', () => {
    for (const name of ['key', 'ivk', 'OVK', 'nk', 'dtk', 'xprv', 'apiKey', 'clientSecret']) {
      expect(isSecretFieldName(name)).toBe(true);
    }
    for (const name of ['publicKey', 'idempotencyKey', 'seedRound', 'kind', 'assetId']) {
      expect(isSecretFieldName(name)).toBe(false);
    }
  });

  it('finds marked secret containers whatever their field name', () => {
    const secret = { [SECRET_MARKER]: true };
    expect(findSecretField({ harmless: secret })).toBe('$.harmless');
    expect(() => assertNoSecrets({ list: [secret] })).toThrow(SecretInPayloadError);
  });

  it('treats payloads too deep to check as unsafe', () => {
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 40; i += 1) {
      const next: Record<string, unknown> = {};
      deep.child = next;
      deep = next;
    }
    expect(() => assertNoSecrets(root)).toThrow(SecretInPayloadError);
  });
});

describe('mock policy', () => {
  it('allows mocks in preview builds only, unless explicitly allowed', () => {
    expect(() => assertMockAllowed('preview', 'x')).not.toThrow();
    expect(() => assertMockAllowed('production', 'x')).toThrow(MockNotAllowedError);
    expect(() =>
      assertMockAllowed({ target: 'production', allowMocksInProduction: true }, 'x'),
    ).not.toThrow();
  });
});
