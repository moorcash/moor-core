import { describe, expect, it } from 'vitest';

import { invert, mod, sqrt } from '../src/field';
import {
  BLS12_381_R,
  CHAIN_FAMILY_EVM,
  JUBJUB_D,
  JUBJUB_IDENTITY,
  JUBJUB_ORDER,
  LABEL_MIX_TAG,
  LABEL_TAG,
  MAX_VALUE,
  SPEND_AUTH_GENERATOR,
  assetIdOf,
  depositLabel,
  deriveSpendAuthGenerator,
  deriveAccountKey,
  deriveSpendingKey,
  diversifierToField,
  domainValue,
  encodeExtData,
  extDataHash,
  feeLaneMoorFeeFor,
  moorFeeOf,
  moorFeeOnTop,
  isOnJubjub,
  jubjubAdd,
  jubjubMul,
  mainOutputLabel,
  mixLabel,
  NOTE_COMMITMENT_TAG,
  NOTE_OWNER_TAG,
  noteCommitment,
  noteCommitmentFromOwner,
  noteOwnerCommitment,
  noteRcm,
  poseidon2Permutation,
  spongeCapacity,
  nullifier,
  outputRho,
  publicAmountField,
  signedPublicAmount,
  spendValidatingKey,
} from '../src/index';
import { deriveSpendingKeyHt56 } from '../src/note';
import { fieldElements } from './inputs';
import { ext } from './joinsplit-fixtures';

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/**
 * Off-circuit values from the Python reference of hash-and-tree.md 5.7 (the design repository's
 * bench/hash-vectors/vectors.json, written by moor_hash.py with hashlib): a second implementation of SHA-256 domain
 * and asset ids and of the BLAKE2b key derivation.
 */
const PYTHON_VECTORS = {
  chainId: 0x1237n,
  poolId: '00000000000000000000000000000000000000000000000000000000000d0d0d',
  token: '0000000000000000000000001111111111111111111111111111111111111111',
  seed: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
  D: 0x008763b4ffab9c6f111a1164de9baca3351df924005322d92395665e2757c7c1n,
  assetId: 0x00479fcd951bc3b839a45bd673a6625c27378539f10b940be430df90a671499fn,
  ask: 0x0a0e06fc347789741c6d82a7541e2a97b5ed699a3ee02f8e8d4ec5860baf57cen,
  nk: 0x0420e693f58194d3c0475a2958cd074a6b32228f15797fc2fbc5677b076be9dcn,
};

/** noteCommitment of the 'notes' fixture below with value 123,456,789 (see 'matches the recorded vector'). */
const NESTED_COMMITMENT_VECTOR =
  0x4eba0c27c4b284ef5c7201d8255e24b55653d2a9c7b740ae62b49675b863c139n;

describe('field helpers', () => {
  it('inverts and takes square roots', () => {
    for (const x of fieldElements('field-helpers', 8)) {
      if (x === 0n) continue;
      expect(mod(x * invert(x))).toBe(1n);
      const root = sqrt(mod(x * x))!;
      expect(mod(root * root)).toBe(mod(x * x));
    }
    expect(() => invert(BLS12_381_R)).toThrow(RangeError);
  });
});

describe('Jubjub', () => {
  it('has the Jubjub parameters: 10241 d + 10240 = 0', () => {
    expect(mod(10241n * JUBJUB_D + 10240n)).toBe(0n);
  });

  it('re-derives the spend authorization generator from its definition', () => {
    expect(deriveSpendAuthGenerator()).toEqual(SPEND_AUTH_GENERATOR);
  });

  it('uses a generator of the prime-order subgroup', () => {
    expect(isOnJubjub(SPEND_AUTH_GENERATOR)).toBe(true);
    expect(SPEND_AUTH_GENERATOR).not.toEqual(JUBJUB_IDENTITY);
    expect(jubjubMul(JUBJUB_ORDER, SPEND_AUTH_GENERATOR)).toEqual(JUBJUB_IDENTITY);
  });

  it('adds completely, the identity and inverse points included', () => {
    const p = jubjubMul(12345n, SPEND_AUTH_GENERATOR);
    expect(jubjubAdd(p, JUBJUB_IDENTITY)).toEqual(p);
    expect(jubjubAdd(p, { u: mod(-p.u), v: p.v })).toEqual(JUBJUB_IDENTITY);
    expect(jubjubAdd(p, p)).toEqual(jubjubMul(2n, p));
  });

  it('takes ask only in [1, r_J)', () => {
    expect(() => spendValidatingKey(0n)).toThrow(RangeError);
    expect(() => spendValidatingKey(JUBJUB_ORDER)).toThrow(RangeError);
    expect(isOnJubjub(spendValidatingKey(JUBJUB_ORDER - 1n))).toBe(true);
  });
});

describe('domain, asset id and key derivation', () => {
  it('match the Python reference', () => {
    const chainId = PYTHON_VECTORS.chainId;
    expect(domainValue(CHAIN_FAMILY_EVM, chainId, hexBytes(PYTHON_VECTORS.poolId))).toBe(
      PYTHON_VECTORS.D,
    );
    expect(assetIdOf(CHAIN_FAMILY_EVM, chainId, hexBytes(PYTHON_VECTORS.token))).toBe(
      PYTHON_VECTORS.assetId,
    );
    expect(deriveSpendingKeyHt56(hexBytes(PYTHON_VECTORS.seed), CHAIN_FAMILY_EVM, chainId)).toEqual(
      {
        ask: PYTHON_VECTORS.ask,
        nk: PYTHON_VECTORS.nk,
      },
    );
  });

  it('derive different account keys per chain and per account', () => {
    const m = new Uint8Array(64).fill(3);
    const sk = deriveAccountKey(m, CHAIN_FAMILY_EVM, 1n, 0);
    expect(sk).toHaveLength(32);
    expect(sk).not.toEqual(deriveAccountKey(m, CHAIN_FAMILY_EVM, 2n, 0));
    expect(sk).not.toEqual(deriveAccountKey(m, CHAIN_FAMILY_EVM, 1n, 1));
    expect(() => deriveAccountKey(new Uint8Array(32), CHAIN_FAMILY_EVM, 1n, 0)).toThrow(RangeError);
  });

  it('derive ask in [1, r_J) and nk below r from sk, unlike the superseded ht 5.6 form', () => {
    const key = deriveSpendingKey(new Uint8Array(32).fill(9));
    expect(key.ask).toBeGreaterThan(0n);
    expect(key.ask).toBeLessThan(JUBJUB_ORDER);
    expect(key.nk).toBeLessThan(BLS12_381_R);
    expect(key).not.toEqual(deriveSpendingKey(new Uint8Array(32).fill(10)));
  });

  it('reads an 11-byte diversifier little-endian', () => {
    expect(diversifierToField(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2))).toBe(
      (2n << 80n) + 1n,
    );
    expect(() => diversifierToField(new Uint8Array(10))).toThrow(RangeError);
  });
});

describe('notes', () => {
  const [domain, assetId, owner, rho] = fieldElements('notes', 4) as [
    bigint,
    bigint,
    bigint,
    bigint,
  ];
  const rseed = new Uint8Array(32).fill(7);
  const label = 99n;

  it('derive rcm from rseed and rho, so a different rho gives a different rcm', () => {
    expect(noteRcm(rseed, rho)).not.toBe(noteRcm(rseed, rho + 1n));
    expect(noteRcm(rseed, rho)).toBeLessThan(BLS12_381_R);
  });

  it('reject values outside u128 and positions outside 2^32', () => {
    const note = { value: MAX_VALUE, assetId, owner, rho, rseed, label };
    expect(() => noteCommitment(domain, note)).not.toThrow();
    expect(() => noteCommitment(domain, { ...note, value: MAX_VALUE + 1n })).toThrow(RangeError);
    expect(() => nullifier(domain, 1n, rho, 1n << 32n)).toThrow(RangeError);
  });

  it('give distinct rho to the five outputs of one transaction', () => {
    const nfs = fieldElements('rho', 3) as [bigint, bigint, bigint];
    expect(new Set([0, 1, 2, 3, 4].map((j) => outputRho(nfs, j))).size).toBe(5);
  });

  describe('nested commitment (ADR-0030 P2)', () => {
    const value = 123_456_789n;
    const note = { value, assetId, owner, rho, rseed, label };
    const rcm = noteRcm(rseed, rho);
    const R = BLS12_381_R;

    /** The sponge spelled out on the raw permutation, independent of hash(). */
    function sponge(tagValue: bigint, inputs: bigint[]): bigint {
      const padded = inputs.length % 2 === 0 ? inputs : [...inputs, 0n];
      let state = [tagValue + BigInt(inputs.length) * (1n << 248n), 0n, 0n];
      for (let i = 0; i < padded.length; i += 2) {
        state = poseidon2Permutation([
          state[0]!,
          (state[1]! + padded[i]!) % R,
          (state[2]! + padded[i + 1]!) % R,
        ]);
      }
      return state[1]!;
    }

    it('is H(note-cm; D, value, asset_id, P) with P = H(note-owner; owner, rho, rcm, label)', () => {
      expect(spongeCapacity(NOTE_OWNER_TAG, 4)).toBe(NOTE_OWNER_TAG + 4n * (1n << 248n));
      const p = sponge(NOTE_OWNER_TAG, [owner, rho, rcm, label]);
      expect(noteOwnerCommitment(owner, rho, rcm, label)).toBe(p);
      expect(noteCommitmentFromOwner(domain, value, assetId, p)).toBe(
        sponge(NOTE_COMMITMENT_TAG, [domain, value, assetId, p]),
      );
      expect(noteCommitment(domain, note)).toBe(noteCommitmentFromOwner(domain, value, assetId, p));
    });

    it('differs from the flat six-input commitment it replaced', () => {
      expect(noteCommitment(domain, note)).not.toBe(
        sponge(NOTE_COMMITMENT_TAG, [domain, value, assetId, owner, rho, rcm]),
      );
    });

    it('changes with the label, so a note cannot be opened under another label', () => {
      expect(noteCommitment(domain, note)).not.toBe(
        noteCommitment(domain, { ...note, label: label + 1n }),
      );
    });

    it('matches the recorded vector', () => {
      // Regression vector from this implementation (no second implementation of the nested form exists yet).
      expect(NOTE_OWNER_TAG).toBe(0x4d4f4f522f76312f6e6f74652d6f776e6572n);
      expect(noteCommitment(domain, note)).toBe(NESTED_COMMITMENT_VECTOR);
    });

    it('lets a holder of P alone finish the note with a later value, as the swap surplus note does', () => {
      const p = noteOwnerCommitment(owner, rho, rcm, label);
      for (const later of [0n, 1n, MAX_VALUE]) {
        expect(noteCommitmentFromOwner(domain, later, assetId, p)).toBe(
          noteCommitment(domain, { ...note, value: later }),
        );
      }
      expect(() => noteCommitmentFromOwner(domain, MAX_VALUE + 1n, assetId, p)).toThrow(RangeError);
      expect(() => noteCommitmentFromOwner(domain, 1n, assetId, R)).toThrow(RangeError);
    });
  });

  describe('labels (ADR-0034 C3)', () => {
    const nf0 = 11n;
    const secret = 12n;

    it('uses the registered tags', () => {
      expect(LABEL_TAG).toBe(0x4d4f4f522f76312f6c6162656cn);
      expect(LABEL_MIX_TAG).toBe(0x4d4f4f522f76312f6c6162656c2d6d6978n);
    });

    it('makes a deposit label depend on the domain, the first nullifier and the secret', () => {
      const base = depositLabel(domain, nf0, secret);
      expect(depositLabel(domain + 1n, nf0, secret)).not.toBe(base);
      expect(depositLabel(domain, nf0 + 1n, secret)).not.toBe(base);
      expect(depositLabel(domain, nf0, secret + 1n)).not.toBe(base);
      expect(() => depositLabel(domain, nf0, BLS12_381_R)).toThrow(RangeError);
    });

    it('mixes in order, so (a, b) and (b, a) are different labels', () => {
      expect(mixLabel(1n, 2n)).not.toBe(mixLabel(2n, 1n));
    });

    it('gives the outputs the label of their real inputs, mixed when they differ or meet a deposit', () => {
      const dep = depositLabel(domain, nf0, secret);
      expect(mainOutputLabel([], true, dep)).toBe(dep);
      expect(mainOutputLabel([], false, dep)).toBe(dep);
      expect(mainOutputLabel([5n], false, dep)).toBe(5n);
      expect(mainOutputLabel([5n, 5n], false, dep)).toBe(5n);
      expect(mainOutputLabel([5n, 6n], false, dep)).toBe(mixLabel(5n, 6n));
      expect(mainOutputLabel([5n], true, dep)).toBe(mixLabel(5n, dep));
      expect(mainOutputLabel([5n, 6n], true, dep)).toBe(mixLabel(mixLabel(5n, 6n), dep));
    });
  });
});

describe('ExtData', () => {
  it('encodes fifteen 32-byte words with int256 two-complement for a withdrawal', () => {
    const encoded = encodeExtData(ext({ extAmount: -1n, swapDataHash: 7n }));
    expect(encoded).toHaveLength(15 * 32);
    expect(encoded[15 * 32 - 1]).toBe(7);
    expect(encoded.subarray(64, 96).every((b) => b === 0xff)).toBe(true);
  });

  it('changes its hash when any bound field changes', () => {
    const base = ext({ relayerFee: 5n, refund: 1n, moorFee: 2n, extAmount: -10n });
    const variants = [
      { recipient: 1n },
      { relayerFee: 6n },
      { refund: 2n },
      { moorFee: 3n },
      { feeLaneMoorFee: 4n },
      { deadline: base.deadline + 1n },
      { token: 1n },
      { extAmount: -11n },
      { ciphertextHashes: [1n, 2n, 3n, 4n, 5n] as const },
      { swapDataHash: 1n },
    ];
    for (const change of variants) {
      expect(extDataHash({ ...base, ...change })).not.toBe(extDataHash(base));
    }
    expect(extDataHash(base)).toBeLessThan(BLS12_381_R);
  });

  it('rejects an address wider than 160 bits', () => {
    expect(() => encodeExtData(ext({ recipient: 1n << 160n }))).toThrow(RangeError);
  });

  it('computes the signed public amount and its field encoding', () => {
    expect(signedPublicAmount({ extAmount: 1_000n, moorFee: 0n })).toBe(1_000n);
    expect(signedPublicAmount({ extAmount: -500n, moorFee: 1n })).toBe(-501n);
    expect(publicAmountField(-501n)).toBe(BLS12_381_R - 501n);
    expect(() => signedPublicAmount({ extAmount: -(1n << 128n), moorFee: 0n })).toThrow(RangeError);
  });

  it('rounds the MOOR fee to the nearest base unit, an exact half up', () => {
    expect(moorFeeOf(0n)).toBe(0n);
    expect(moorFeeOf(499n)).toBe(0n);
    expect(moorFeeOf(500n)).toBe(1n);
    expect(moorFeeOf(1_499n)).toBe(1n);
    expect(moorFeeOf(1_500n)).toBe(2n);
    expect(moorFeeOf(100_000_500n)).toBe(100_001n);
  });

  it('puts the fee inside the amount entered: f = moorFeeOf(paidOut + f), the smallest such f', () => {
    for (const paidOut of [0n, 499n, 998_500n, 2n * 10n ** 15n, 1_498_499_999_999_500n]) {
      const fee = moorFeeOnTop(paidOut);
      expect(moorFeeOf(paidOut + fee)).toBe(fee);
      if (fee > 0n) expect(moorFeeOf(paidOut + fee - 1n)).not.toBe(fee - 1n);
    }
    expect(moorFeeOnTop(2n * 10n ** 15n)).toBe(2_002_002_002_002n);
  });

  it('charges the fee lane unless the main lane is a native-coin withdrawal', () => {
    const fees = { relayerFee: 2n * 10n ** 15n, refund: 10n ** 15n, swapDataHash: 0n };
    const onFeeLane = moorFeeOnTop(3n * 10n ** 15n);
    expect(feeLaneMoorFeeFor({ ...fees, extAmount: 0n, token: 0n })).toBe(onFeeLane);
    expect(feeLaneMoorFeeFor({ ...fees, extAmount: -5n, token: 1n })).toBe(onFeeLane);
    expect(feeLaneMoorFeeFor({ ...fees, extAmount: 5n, token: 0n })).toBe(onFeeLane);
    expect(feeLaneMoorFeeFor({ ...fees, extAmount: -5n, token: 0n })).toBe(0n);
    // A swap out of the native coin is not a withdrawal and gets no waiver (ADR-0030 P6).
    expect(feeLaneMoorFeeFor({ ...fees, extAmount: -5n, token: 0n, swapDataHash: 1n })).toBe(
      onFeeLane,
    );
    expect(
      feeLaneMoorFeeFor({ relayerFee: 0n, refund: 0n, extAmount: 0n, token: 0n, swapDataHash: 0n }),
    ).toBe(0n);
  });
});
