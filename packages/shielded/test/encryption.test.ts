import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { blake2b } from '@noble/hashes/blake2';
import { keccak_256 } from '@noble/hashes/sha3';
import { describe, expect, it } from 'vitest';

import {
  BLS12_381_R,
  bigIntToBytesLE,
  bytesToBigIntBE,
  domainValue,
  noteCommitment,
  outputRho,
} from '@moor/circuits';
import type { Note } from '@moor/circuits';

import { concatBytes } from '../src/bytes';
import {
  CIPHERTEXT_BYTES,
  MEMO_BYTES,
  ciphertextHash,
  decodeAddress,
  decryptNote,
  decryptOutgoing,
  deriveShieldedKeys,
  diversifiedBase,
  encodeAddress,
  encryptNote,
  ephemeralSecret,
  evmChain,
  newPaymentAddress,
} from '../src/index';
import type { PaymentAddress } from '../src/index';
import { decodeGroupElement } from '../src/group';

const chain = evmChain(84532n);
const domain = domainValue(1, 84532n, new Uint8Array(32).fill(9));
const alice = deriveShieldedKeys(new Uint8Array(64).fill(1), chain);
const bob = deriveShieldedKeys(new Uint8Array(64).fill(2), chain);
const rho = outputRho([11n, 12n, 13n], 0);

function noteTo(address: PaymentAddress, value = 1_234_567n): Note {
  return {
    value,
    assetId: 0x1234n,
    owner: address.ownerD,
    rho,
    rseed: crypto.getRandomValues(new Uint8Array(32)),
    label: 0x1abe1n,
  };
}

function sealed(to: PaymentAddress, value?: bigint, memo?: Uint8Array) {
  const note = noteTo(to, value);
  const ciphertext = encryptNote({
    note,
    recipient: to,
    domain,
    ovk: alice.ovk,
    ...(memo ? { memo } : {}),
  });
  return { note, ciphertext, commitment: noteCommitment(domain, note) };
}

describe('note encryption', () => {
  it('lets the recipient, and only the recipient, decrypt and re-open the note', () => {
    const address = decodeAddress(encodeAddress(newPaymentAddress(bob)), chain);
    const memo = new TextEncoder().encode('rent, March');
    const { note, ciphertext, commitment } = sealed(address, 10n ** 30n, memo);
    expect(ciphertext).toHaveLength(CIPHERTEXT_BYTES);

    const opened = decryptNote(ciphertext, bob, { domain, rho, commitment });
    expect(opened?.note).toEqual(note);
    expect(opened?.diversifier).toEqual(address.diversifier);
    expect(new TextDecoder().decode(opened!.memo.subarray(0, memo.length))).toBe('rent, March');
    expect(opened!.memo.subarray(memo.length).every((b) => b === 0)).toBe(true);

    expect(decryptNote(ciphertext, alice, { domain, rho, commitment })).toBeUndefined();
  });

  it('gives every output the same size, whatever the value or memo', () => {
    const to = newPaymentAddress(bob);
    const sizes = [
      sealed(to, 0n).ciphertext.length,
      sealed(to, (1n << 128n) - 1n, new Uint8Array(MEMO_BYTES).fill(1)).ciphertext.length,
    ];
    expect(sizes).toEqual([CIPHERTEXT_BYTES, CIPHERTEXT_BYTES]);
    expect(() =>
      encryptNote({
        note: noteTo(to),
        recipient: to,
        domain,
        ovk: alice.ovk,
        memo: new Uint8Array(MEMO_BYTES + 1),
      }),
    ).toThrow(/memo/);
  });

  it('lets the sender recover the note and its recipient with the outgoing viewing key', () => {
    const address = newPaymentAddress(bob);
    const { note, ciphertext, commitment } = sealed(address);
    const recovered = decryptOutgoing(ciphertext, alice, { domain, rho, commitment });
    expect(recovered?.note).toEqual(note);
    expect(recovered?.recipient).toEqual(address);
    expect(decryptOutgoing(ciphertext, bob, { domain, rho, commitment })).toBeUndefined();
  });

  it('rejects any changed byte, and a wrong rho, commitment or domain', () => {
    const { ciphertext, commitment } = sealed(newPaymentAddress(bob));
    const flip = (index: number) => {
      const tampered = Uint8Array.from(ciphertext);
      tampered[index]! ^= 1;
      return tampered;
    };
    // epk and the note ciphertext; the outgoing part is checked by decryptOutgoing (the recipient never reads it).
    for (const index of [0, 31, 32, 100, 203]) {
      expect(
        decryptNote(flip(index), bob, { domain, rho, commitment }),
        `byte ${index}`,
      ).toBeUndefined();
    }
    for (const index of [0, 100, 204, 250, CIPHERTEXT_BYTES - 1]) {
      expect(
        decryptOutgoing(flip(index), alice, { domain, rho, commitment }),
        `byte ${index}`,
      ).toBeUndefined();
    }
    expect(decryptNote(ciphertext.subarray(1), bob, { domain, rho, commitment })).toBeUndefined();
    expect(decryptNote(ciphertext, bob, { domain, rho: rho + 1n, commitment })).toBeUndefined();
    expect(
      decryptNote(ciphertext, bob, { domain, rho, commitment: commitment + 1n }),
    ).toBeUndefined();
    expect(decryptNote(ciphertext, bob, { domain: domain + 1n, rho, commitment })).toBeUndefined();
  });

  it('refuses a note encrypted to one address while naming another (the probing attack of key-hierarchy 5.4)', () => {
    const x = newPaymentAddress(bob);
    const y = newPaymentAddress(bob);
    // The payer builds epk and the key on y's base and key, but writes x's diversifier and owner in the plaintext.
    const note = noteTo(x);
    const esk = ephemeralSecret(note.rseed, rho);
    const epk = diversifiedBase(chain, y.diversifier).multiply(esk).toRawBytes();
    const shared = decodeGroupElement(y.pkD)!.multiply(esk).toRawBytes();
    const key = blake2b(concatBytes(shared, epk), {
      dkLen: 32,
      personalization: new TextEncoder().encode('MOOR_v1_NoteKDF_'),
    });
    const plaintext = concatBytes(
      Uint8Array.of(1),
      x.diversifier,
      bigIntToBytesLE(note.value, 16),
      bigIntToBytesLE(note.assetId, 32),
      note.rseed,
      new Uint8Array(MEMO_BYTES),
    );
    const ciphertext = concatBytes(
      epk,
      chacha20poly1305(key, new Uint8Array(12)).encrypt(plaintext),
      new Uint8Array(112),
    );
    expect(
      decryptNote(ciphertext, bob, { domain, rho, commitment: noteCommitment(domain, note) }),
    ).toBeUndefined();
  });

  it('refuses to encrypt a note whose owner is not the recipient address', () => {
    const to = newPaymentAddress(bob);
    const other = newPaymentAddress(bob);
    expect(() =>
      encryptNote({ note: noteTo(other), recipient: to, domain, ovk: alice.ovk }),
    ).toThrow(/not owned/);
  });

  it('hashes ciphertexts with keccak256, as Pool.transact checks them', () => {
    const { ciphertext } = sealed(newPaymentAddress(bob));
    const hash = ciphertextHash(ciphertext);
    expect(hash).toBe(bytesToBigIntBE(keccak_256(ciphertext)));
    expect(hash).toBeLessThan(1n << 256n);
    expect(BLS12_381_R).toBeLessThan(1n << 255n);
  });
});
