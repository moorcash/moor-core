import { bech32m } from '@scure/base';
import { describe, expect, it } from 'vitest';

import { BLS12_381_R, bigIntToBytesLE } from '@moor/circuits';

import { concatBytes, fromHex, toHex } from '../src/bytes';
import {
  ADDRESS_PAYLOAD_BYTES,
  InvalidAddressError,
  addressLength,
  decodeAddress,
  deriveShieldedKeys,
  encodeAddress,
  evmChain,
  f4jumble,
  f4jumbleInverse,
  newPaymentAddress,
} from '../src/index';
import f4jumbleVectors from './fixtures/f4jumble-vectors.json';

const m = new Uint8Array(64).fill(3);
const sepolia = deriveShieldedKeys(m, evmChain(84532n));
const base = deriveShieldedKeys(m, evmChain(8453n));

/** Encodes a hand-made payload the way encodeAddress would, to reach the decoder's later checks. */
function encodeRaw(prefix: string, payload: Uint8Array): string {
  return bech32m.encode(prefix, bech32m.toWords(f4jumble(payload)), false);
}

function payloadOf(text: string): Uint8Array {
  const { words } = bech32m.decode(text as `${string}1${string}`, false);
  return f4jumbleInverse(bech32m.fromWords(words));
}

describe('F4Jumble', () => {
  it.each(f4jumbleVectors.vectors)(
    'matches the standard vectors for $normal.length hex chars',
    ({ normal, jumbled }) => {
      expect(toHex(f4jumble(fromHex(normal)))).toBe(`0x${jumbled}`);
      expect(toHex(f4jumbleInverse(fromHex(jumbled)))).toBe(`0x${normal}`);
    },
  );

  it('refuses inputs shorter than 48 bytes', () => {
    expect(() => f4jumble(new Uint8Array(47))).toThrow(RangeError);
  });
});

describe('MOOR address', () => {
  it('round-trips on Base (moor, 141 characters) and Base Sepolia (moort, 142)', () => {
    for (const [keys, prefix, length] of [
      [base, 'moor1', 141],
      [sepolia, 'moort1', 142],
    ] as const) {
      const address = newPaymentAddress(keys);
      const text = encodeAddress(address);
      expect(text.startsWith(prefix)).toBe(true);
      expect(text).toHaveLength(length);
      expect(addressLength(prefix.slice(0, -1))).toBe(length);
      expect(decodeAddress(text, keys.chain)).toEqual(address);
    }
  });

  it('round-trips many random addresses', () => {
    for (let i = 0; i < 50; i++) {
      const address = newPaymentAddress(sepolia);
      expect(decodeAddress(encodeAddress(address))).toEqual(address);
    }
  });

  it('rejects every single-character change', () => {
    const text = encodeAddress(newPaymentAddress(sepolia));
    const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
    for (let i = 'moort1'.length; i < text.length; i += 7) {
      const swapped = alphabet[(alphabet.indexOf(text[i]!) + 1) % alphabet.length]!;
      const corrupted = text.slice(0, i) + swapped + text.slice(i + 1);
      expect(() => decodeAddress(corrupted)).toThrow(InvalidAddressError);
    }
  });

  it('rejects uppercase, truncation and a placeholder string', () => {
    const text = encodeAddress(newPaymentAddress(sepolia));
    expect(() => decodeAddress(text.toUpperCase())).toThrow(/lowercase/);
    expect(() => decodeAddress(text.slice(0, -1))).toThrow(InvalidAddressError);
    expect(() => decodeAddress('moor1abcdefgh')).toThrow(InvalidAddressError);
    expect(() => decodeAddress('')).toThrow(InvalidAddressError);
  });

  it('rejects an address for another chain, or a prefix that does not match its chain', () => {
    const text = encodeAddress(newPaymentAddress(sepolia));
    expect(() => decodeAddress(text, evmChain(8453n))).toThrow(/for chain 84532, not 8453/);
    const payload = payloadOf(text);
    expect(() => decodeAddress(encodeRaw('moor', payload))).toThrow(/prefix moor does not match/);

    const unknownChain = Uint8Array.from(payload);
    unknownChain.set([0, 0, 0, 1], 2);
    expect(() => decodeAddress(encodeRaw('moort', unknownChain))).toThrow(/unsupported chain/);
  });

  it('rejects a bad version, pk_d or owner_d, and the wrong payload size', () => {
    const payload = payloadOf(encodeAddress(newPaymentAddress(sepolia)));
    expect(payload).toHaveLength(ADDRESS_PAYLOAD_BYTES);

    const version = Uint8Array.from(payload);
    version[0] = 2;
    expect(() => decodeAddress(encodeRaw('moort', version))).toThrow(/version/);

    const pkD = Uint8Array.from(payload);
    pkD.fill(0xff, 17, 49);
    expect(() => decodeAddress(encodeRaw('moort', pkD))).toThrow(/pk_d/);

    const identity = Uint8Array.from(payload);
    identity.fill(0, 17, 49);
    expect(() => decodeAddress(encodeRaw('moort', identity))).toThrow(/pk_d/);

    const ownerD = Uint8Array.from(payload);
    ownerD.set(bigIntToBytesLE(BLS12_381_R, 32), 49);
    expect(() => decodeAddress(encodeRaw('moort', ownerD))).toThrow(/owner_d/);

    const longer = concatBytes(payload, Uint8Array.of(0));
    expect(() => decodeAddress(encodeRaw('moort', longer))).toThrow(/length/);
  });

  it('uses the moor prefix on Robinhood Chain and keeps it apart from Base by chain id', () => {
    const robinhood = evmChain(4663n);
    const text = encodeAddress(newPaymentAddress(deriveShieldedKeys(m, robinhood)));
    expect(text.startsWith('moor1')).toBe(true);
    expect(decodeAddress(text, robinhood).chain.chainId).toBe(4663n);
    expect(() => decodeAddress(text, evmChain(8453n))).toThrow(/for chain 4663, not 8453/);
  });

  it('refuses to encode for a chain without a prefix', () => {
    const address = newPaymentAddress(deriveShieldedKeys(m, evmChain(1n)));
    expect(() => encodeAddress(address)).toThrow(/no MOOR address prefix/);
  });
});
