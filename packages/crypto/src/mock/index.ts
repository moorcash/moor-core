import { assertMockAllowed } from '@moor/shared';
import type { BuildTarget, MockPolicy } from '@moor/shared';

import { circuitId, cryptoVersion } from '../interfaces';
import type { Bytes, CircuitId, CryptoSuite, Hash, Proof, ShieldedPool } from '../interfaces';

/**
 * MOCK_NOT_PRIVATE. Everything in this module is a stand-in so the apps can run end to end in Phase A. It is
 * not cryptography: outputs are predictable, proofs prove nothing, signatures can be forged, and no privacy
 * property holds. The note layout below is test data and says nothing about the real note format.
 */
export const MOCK_NOT_PRIVATE = 'MOCK_NOT_PRIVATE' as const;

export const MOCK_CRYPTO_VERSION = cryptoVersion('mock-v0');

/** Placeholder circuit names. The real circuit set is not designed yet; these only exercise the plumbing. */
export const MOCK_CIRCUITS: readonly CircuitId[] = [
  circuitId('mock-deposit'),
  circuitId('mock-transfer'),
  circuitId('mock-withdraw'),
];

export interface MockNote {
  readonly assetId: string;
  readonly amount: bigint;
  readonly owner: Bytes;
}

export interface MockSecretKey {
  readonly seed: Bytes;
}

/**
 * What the mock scanner is given: the owner value derived on the device, never the spending seed. A real detection
 * secret is a separate key; this stand-in only keeps the two roles apart in the types.
 */
export interface MockDetectionSecret {
  readonly owner: Bytes;
}

export type MockCryptoSuite = CryptoSuite<MockNote, MockSecretKey, unknown, MockDetectionSecret>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** FNV-1a over the concatenated inputs, stretched to 32 bytes. Not collision resistant; for test data only. */
export const mockHash: Hash = {
  name: `${MOCK_NOT_PRIVATE}-fnv1a`,
  digest(inputs) {
    const out = new Uint8Array(32);
    const view = new DataView(out.buffer);
    for (let lane = 0; lane < 8; lane += 1) {
      let h = (0x811c9dc5 ^ lane) >>> 0;
      for (const input of inputs) {
        // Length prefix so ["ab", "c"] and ["a", "bc"] differ.
        for (const byte of [input.length & 0xff, (input.length >>> 8) & 0xff, ...input]) {
          h = Math.imul(h ^ byte, 0x01000193) >>> 0;
        }
      }
      view.setUint32(lane * 4, h);
    }
    return Promise.resolve(out);
  },
};

function encodeMockNote(note: MockNote): Bytes {
  return encoder.encode(
    JSON.stringify({
      mock: MOCK_NOT_PRIVATE,
      assetId: note.assetId,
      amount: note.amount.toString(),
      owner: [...note.owner],
    }),
  );
}

function decodeMockNote(bytes: Bytes): MockNote {
  const parsed = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
  const { mock, assetId, amount, owner } = parsed;
  if (
    mock !== MOCK_NOT_PRIVATE ||
    typeof assetId !== 'string' ||
    typeof amount !== 'string' ||
    !/^\d+$/.test(amount) ||
    !Array.isArray(owner) ||
    !owner.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  ) {
    throw new TypeError('Not a mock note');
  }
  return { assetId, amount: BigInt(amount), owner: Uint8Array.from(owner as number[]) };
}

function equalBytes(a: Bytes, b: Bytes): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

const deriveOwner = (secret: MockSecretKey) =>
  mockHash.digest([encoder.encode('mock-owner'), secret.seed]);

const suite: MockCryptoSuite = {
  version: MOCK_CRYPTO_VERSION,
  label: MOCK_NOT_PRIVATE,
  circuits: MOCK_CIRCUITS,
  providesPrivacy: false,
  hash: mockHash,
  noteCodec: { encode: encodeMockNote, decode: decodeMockNote },
  commitment: { commit: (note) => mockHash.digest([encodeMockNote(note)]) },
  ownerDerivation: { deriveOwner },
  nullifier: {
    derive: (note, secret) =>
      mockHash.digest([encoder.encode('mock-nullifier'), encodeMockNote(note), secret.seed]),
  },
  spendAuthorization: {
    sign: (message, secret) => mockHash.digest([encoder.encode('mock-sig'), message, secret.seed]),
    // A mock signature cannot be checked against a public key; accept only well-formed 32-byte values.
    verify: (_message, signature) => Promise.resolve(signature.length === 32),
  },
  noteDetector: {
    location: 'client-only',
    detect(outputs, { owner }) {
      const mine: MockNote[] = [];
      for (const output of outputs) {
        try {
          const note = decodeMockNote(output);
          if (equalBytes(note.owner, owner)) mine.push(note);
        } catch {
          // Outputs that are not mock notes simply are not ours.
        }
      }
      return Promise.resolve(mine);
    },
  },
  prover: {
    prove(circuit): Promise<Proof> {
      if (!MOCK_CIRCUITS.includes(circuit)) {
        return Promise.reject(new Error(`Mock suite has no circuit ${circuit}`));
      }
      return Promise.resolve({
        cryptoVersion: MOCK_CRYPTO_VERSION,
        circuitId: circuit,
        bytes: encoder.encode(MOCK_NOT_PRIVATE),
        publicInputs: [],
      });
    },
  },
  verifier: {
    // Proves nothing: it only checks the proof is a mock proof for a mock circuit.
    verify: (proof) =>
      Promise.resolve(
        proof.cryptoVersion === MOCK_CRYPTO_VERSION &&
          MOCK_CIRCUITS.includes(proof.circuitId) &&
          decoder.decode(proof.bytes) === MOCK_NOT_PRIVATE,
      ),
  },
};

/** Returns the mock suite, or throws in a production build so a mock can never ship as real cryptography. */
export function createMockCryptoSuite(policy: BuildTarget | MockPolicy): MockCryptoSuite {
  assertMockAllowed(policy, 'Mock crypto suite');
  return suite;
}

export interface MockShieldedPool extends ShieldedPool {
  /** Test helper standing in for an onchain spend. There is no admin path: nothing can be frozen or seized. */
  recordSpend(nullifier: Bytes, newRoot: Bytes): void;
}

/** In-memory pool state for tests and previews. MOCK_NOT_PRIVATE; refuses to run in a production build. */
export function createMockShieldedPool(
  policy: BuildTarget | MockPolicy,
  chainId: string,
): MockShieldedPool {
  assertMockAllowed(policy, 'Mock shielded pool');
  const roots: Bytes[] = [new Uint8Array(32)];
  const spent: Bytes[] = [];
  return {
    chainId,
    cryptoVersion: MOCK_CRYPTO_VERSION,
    currentRoot: () => Promise.resolve(roots.at(-1) ?? new Uint8Array(32)),
    isKnownRoot: (root) => Promise.resolve(roots.some((known) => equalBytes(known, root))),
    isNullifierSpent: (nullifier) =>
      Promise.resolve(spent.some((known) => equalBytes(known, nullifier))),
    recordSpend(nullifier, newRoot) {
      if (spent.some((known) => equalBytes(known, nullifier))) {
        throw new Error('Nullifier already spent');
      }
      spent.push(Uint8Array.from(nullifier));
      roots.push(Uint8Array.from(newRoot));
    },
  };
}
