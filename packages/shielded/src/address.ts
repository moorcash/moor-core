import {
  DIVERSIFIER_BYTES,
  bigIntToBytesBE,
  bigIntToBytesLE,
  bytesToBigIntBE,
  bytesToBigIntLE,
  isFieldElement,
} from '@moor/circuits';
import { bech32m } from '@scure/base';

import { concatBytes } from './bytes';
import { addressPrefix } from './chain';
import type { ChainRef } from './chain';
import { f4jumble, f4jumbleInverse } from './f4jumble';
import { GROUP_ELEMENT_BYTES, decodeGroupElement } from './group';
import type { PaymentAddress } from './keys';

/**
 * MOOR address (proposal T3): bech32m(hrp, F4Jumble(version || chain_family || chain_tag || d || pk_d || owner_d)),
 * 81 bytes before encoding. chain_tag is the EVM chain id as a 4-byte big-endian integer, so a wallet refuses an
 * address made for another chain before it builds anything. owner_d is a field element, 32 bytes little-endian.
 */
export const ADDRESS_VERSION = 1;
const CHAIN_TAG_BYTES = 4;
export const ADDRESS_PAYLOAD_BYTES =
  1 + 1 + CHAIN_TAG_BYTES + DIVERSIFIER_BYTES + GROUP_ELEMENT_BYTES + 32;

const BECH32_CHECKSUM_CHARS = 6;

/** Length of the encoded address for a prefix: 141 characters for `moor`, 142 for `moort`. */
export function addressLength(prefix: string): number {
  return prefix.length + 1 + Math.ceil((ADDRESS_PAYLOAD_BYTES * 8) / 5) + BECH32_CHECKSUM_CHARS;
}

export class InvalidAddressError extends Error {
  override name = 'InvalidAddressError';
}

export function encodeAddress(address: PaymentAddress): string {
  const { chain } = address;
  const prefix = addressPrefix(chain);
  if (address.diversifier.length !== DIVERSIFIER_BYTES)
    throw new RangeError('bad diversifier length');
  if (address.pkD.length !== GROUP_ELEMENT_BYTES) throw new RangeError('bad pk_d length');
  if (!isFieldElement(address.ownerD)) throw new RangeError('owner_d is not a field element');
  const payload = concatBytes(
    Uint8Array.of(ADDRESS_VERSION, chain.chainFamily),
    bigIntToBytesBE(chain.chainId, CHAIN_TAG_BYTES),
    address.diversifier,
    address.pkD,
    bigIntToBytesLE(address.ownerD, 32),
  );
  return bech32m.encode(prefix, bech32m.toWords(f4jumble(payload)), false);
}

/**
 * Strict decoding: lowercase only, the exact length, a valid bech32m checksum with zero padding, version 1, a known
 * chain whose prefix matches, a canonical non-identity pk_d and owner_d below r. Pass `expectedChain` to refuse an
 * address for any other chain.
 */
export function decodeAddress(text: string, expectedChain?: ChainRef): PaymentAddress {
  if (text !== text.toLowerCase()) throw new InvalidAddressError('a MOOR address is lowercase');
  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32m.decode(text as `${string}1${string}`, false);
  } catch (cause) {
    throw new InvalidAddressError('not a valid bech32m string', { cause });
  }
  let payload: Uint8Array;
  try {
    payload = f4jumbleInverse(bech32m.fromWords(decoded.words));
  } catch (cause) {
    throw new InvalidAddressError('the address data is malformed', { cause });
  }
  if (payload.length !== ADDRESS_PAYLOAD_BYTES) {
    throw new InvalidAddressError('wrong address length');
  }
  if (payload[0] !== ADDRESS_VERSION) throw new InvalidAddressError('unknown address version');

  let offset = 1;
  const take = (n: number) => payload.subarray(offset, (offset += n));
  const chain: ChainRef = {
    chainFamily: take(1)[0]!,
    chainId: bytesToBigIntBE(take(CHAIN_TAG_BYTES)),
  };
  let prefix: string;
  try {
    prefix = addressPrefix(chain);
  } catch (cause) {
    throw new InvalidAddressError('the address names an unsupported chain', { cause });
  }
  if (decoded.prefix !== prefix) {
    throw new InvalidAddressError(`prefix ${decoded.prefix} does not match the address's chain`);
  }
  if (text.length !== addressLength(prefix)) throw new InvalidAddressError('wrong address length');
  if (
    expectedChain !== undefined &&
    (expectedChain.chainFamily !== chain.chainFamily || expectedChain.chainId !== chain.chainId)
  ) {
    throw new InvalidAddressError(
      `the address is for chain ${chain.chainId}, not ${expectedChain.chainId}`,
    );
  }
  const diversifier = Uint8Array.from(take(DIVERSIFIER_BYTES));
  const pkD = Uint8Array.from(take(GROUP_ELEMENT_BYTES));
  if (decodeGroupElement(pkD) === undefined)
    throw new InvalidAddressError('pk_d is not a valid key');
  const ownerD = bytesToBigIntLE(take(32));
  if (!isFieldElement(ownerD)) throw new InvalidAddressError('owner_d is out of range');
  return { chain, diversifier, pkD, ownerD };
}
