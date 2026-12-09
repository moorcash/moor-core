import { MockNotAllowedError } from '@moor/shared';
import { describe, expect, it } from 'vitest';

import { CryptoSuiteRegistry, circuitId, cryptoVersion } from '../src/index';
import {
  MOCK_CIRCUITS,
  MOCK_CRYPTO_VERSION,
  MOCK_NOT_PRIVATE,
  createMockCryptoSuite,
  createMockShieldedPool,
  mockHash,
} from '../src/mock/index';

const suite = createMockCryptoSuite('preview');
const transfer = circuitId('mock-transfer');
const bytes = (text: string) => new TextEncoder().encode(text);

describe('identifiers', () => {
  it('validates crypto versions and circuit ids', () => {
    expect(cryptoVersion('mock-v0')).toBe('mock-v0');
    expect(() => cryptoVersion('Mock V0')).toThrow(TypeError);
    expect(() => circuitId('')).toThrow(TypeError);
  });
});

describe('crypto suite registry', () => {
  it('resolves suites by crypto version and rejects duplicates', () => {
    const registry = new CryptoSuiteRegistry();
    registry.register(suite);
    expect(registry.get(MOCK_CRYPTO_VERSION)).toBe(suite);
    expect(registry.versions()).toEqual([MOCK_CRYPTO_VERSION]);
    expect(() => registry.register(suite)).toThrow(/already registered/);
    expect(() => registry.get(cryptoVersion('unknown-v1'))).toThrow(/No crypto suite/);
  });

  it('refuses a suite that claims privacy or an unknown review status', () => {
    const registry = new CryptoSuiteRegistry();
    const claimsPrivacy = { ...suite, version: cryptoVersion('claims-v1'), providesPrivacy: true };
    const unknownStatus = { ...suite, version: cryptoVersion('reviewed-v1'), label: 'REVIEWED' };
    expect(() => registry.register(claimsPrivacy as unknown as typeof suite)).toThrow(/claims/);
    expect(() => registry.register(unknownStatus as unknown as typeof suite)).toThrow(/claims/);
    expect(registry.versions()).toEqual([]);
  });

  it('verifies proofs only through the (crypto version, circuit id) they name', async () => {
    const registry = new CryptoSuiteRegistry();
    registry.register(suite);
    const proof = await suite.prover.prove(transfer, null);
    await expect(registry.verify(proof)).resolves.toBe(true);
    await expect(registry.verify({ ...proof, circuitId: circuitId('unknown') })).rejects.toThrow(
      /has no circuit/,
    );
    await expect(
      registry.verify({ ...proof, cryptoVersion: cryptoVersion('other-v1') }),
    ).rejects.toThrow(/No crypto suite/);
  });
});

describe('mock suite', () => {
  it('refuses to load in a production build unless explicitly allowed', () => {
    expect(() => createMockCryptoSuite('production')).toThrow(MockNotAllowedError);
    expect(() => createMockShieldedPool('production', 'eip155:31337')).toThrow(MockNotAllowedError);
    expect(
      createMockCryptoSuite({ target: 'production', allowMocksInProduction: true }).label,
    ).toBe(MOCK_NOT_PRIVATE);
  });

  it('says plainly that it provides no privacy', () => {
    expect(suite.providesPrivacy).toBe(false);
    expect(suite.label).toBe('MOCK_NOT_PRIVATE');
    expect(suite.hash.name).toMatch(/^MOCK_NOT_PRIVATE/);
  });

  it('is deterministic and separates inputs by length', async () => {
    expect(await mockHash.digest([bytes('moor')])).toEqual(await mockHash.digest([bytes('moor')]));
    expect(await mockHash.digest([bytes('ab'), bytes('c')])).not.toEqual(
      await mockHash.digest([bytes('a'), bytes('bc')]),
    );
  });

  it('round-trips a mock note and rejects anything else', () => {
    const note = { assetId: 'eip155:31337/native', amount: 42n, owner: new Uint8Array([1, 2, 3]) };
    const codec = suite.noteCodec;
    expect(codec.decode(codec.encode(note))).toEqual(note);
    expect(() => codec.decode(bytes('{"amount":"1"}'))).toThrow(/Not a mock note/);
  });

  it('only proves its own circuits and rejects foreign proofs', async () => {
    await expect(suite.prover.prove(circuitId('real-transfer'), null)).rejects.toThrow();
    const proof = await suite.prover.prove(MOCK_CIRCUITS[0] ?? transfer, null);
    await expect(suite.verifier.verify({ ...proof, bytes: bytes('forged') })).resolves.toBe(false);
  });

  it('detects only notes matching the detection secret, on the client', async () => {
    const alice = { seed: bytes('alice') };
    const bob = { seed: bytes('bob') };
    const note = async (secret: { seed: Uint8Array }, amount: bigint) =>
      suite.noteCodec.encode({
        assetId: 'eip155:31337/native',
        amount,
        owner: await suite.ownerDerivation.deriveOwner(secret),
      });
    const outputs = [await note(alice, 1n), await note(bob, 2n), bytes('garbage')];
    expect(suite.noteDetector.location).toBe('client-only');
    // The scanner gets only the detection secret, never alice's spending seed.
    const found = await suite.noteDetector.detect(outputs, {
      owner: await suite.ownerDerivation.deriveOwner(alice),
    });
    expect(found.map((n) => n.amount)).toEqual([1n]);
  });
});

describe('mock shielded pool', () => {
  it('tracks roots and spent nullifiers and has no admin controls', async () => {
    const pool = createMockShieldedPool('preview', 'eip155:31337');
    const nullifier = bytes('n1');
    const root = new Uint8Array(32).fill(7);
    await expect(pool.isNullifierSpent(nullifier)).resolves.toBe(false);
    pool.recordSpend(nullifier, root);
    await expect(pool.isNullifierSpent(nullifier)).resolves.toBe(true);
    await expect(pool.currentRoot()).resolves.toEqual(root);
    await expect(pool.isKnownRoot(new Uint8Array(32))).resolves.toBe(true);
    expect(() => pool.recordSpend(nullifier, root)).toThrow(/already spent/);
    for (const forbidden of ['freeze', 'seize', 'pause', 'withdrawOnly', 'setAdmin']) {
      expect(forbidden in pool).toBe(false);
    }
  });
});
