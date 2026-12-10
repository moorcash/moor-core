import {
  DIVERSIFIER_BYTES,
  bytesToBigIntBE,
  deriveAccountKey,
  deriveSpendingKey,
  diversifiedOwner,
  diversifierToField,
  ownerKey,
  prf,
} from '@moor/circuits';
import type { SpendingKey } from '@moor/circuits';
import { blake2b } from '@noble/hashes/blake2';
import { randomBytes } from '@noble/hashes/utils';
import { isAddressEqual, recoverTypedDataAddress } from 'viem';
import type { Address, Hex } from 'viem';

import { bytesEqual, fromHex } from './bytes';
import type { ChainRef } from './chain';
import { diversifiedBase, nonzeroScalar } from './group';

const encoder = new TextEncoder();

/** secp256k1 group order; a signature's s must be at most half of it (EIP-2, no malleable twin). */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export const KEY_ROOT_PURPOSE = 'MOOR account key v1';
export const KEY_ROOT_NOTICE =
  'Signing this creates your private MOOR keys for this network. It is not a transaction: it moves no funds and ' +
  'costs no gas. Sign it only in the MOOR app. Anyone who gets this signature can spend your private balance.';

/** BLAKE2b personalisation of the key root (ADR-0024 C4: 16 bytes, the proposal's 15-byte label with `_` added). */
export const KEY_ROOT_PERSONALIZATION = 'MOOR_v1_SigSeed_';

/**
 * The EIP-712 message whose signature is the key root (ADR-0012 D5, proposal T2). The chain id sits in the domain,
 * so each chain needs its own signature and gets unrelated keys. No verifyingContract: the keys belong to the
 * account on that chain, not to one pool deployment.
 */
export function keyRootTypedData(chainId: bigint | number) {
  return {
    domain: { name: 'MOOR', version: '1', chainId: BigInt(chainId) },
    types: {
      MoorAccountKey: [
        { name: 'purpose', type: 'string' },
        { name: 'notice', type: 'string' },
      ],
    },
    primaryType: 'MoorAccountKey',
    message: { purpose: KEY_ROOT_PURPOSE, notice: KEY_ROOT_NOTICE },
  } as const;
}

/**
 * r || s of a 65-byte signature, with every malleable or degenerate form refused: s above n/2 (its twin n - s signs
 * the same message, and would give a second root), r or s zero or out of range, or a v other than 27/28 (0/1).
 */
export function parseKeyRootSignature(signature: Hex | Uint8Array): Uint8Array {
  const bytes = typeof signature === 'string' ? fromHex(signature) : signature;
  if (bytes.length !== 65)
    throw new RangeError('the key-root signature must be 65 bytes (r, s, v)');
  const r = bytesToBigIntBE(bytes.subarray(0, 32));
  const s = bytesToBigIntBE(bytes.subarray(32, 64));
  const v = bytes[64]!;
  if (r === 0n || r >= SECP256K1_N) throw new RangeError('signature r out of range');
  if (s === 0n || s > SECP256K1_N / 2n)
    throw new RangeError('signature s is malleable or out of range');
  if (![0, 1, 27, 28].includes(v)) throw new RangeError('signature v must be 27 or 28');
  return bytes.slice(0, 64);
}

/** m = BLAKE2b-512(personal "MOOR_v1_SigSeed_", r || s): the 64-byte root every key of this chain comes from. */
export function keyRootFromSignature(signature: Hex | Uint8Array): Uint8Array {
  return blake2b(parseKeyRootSignature(signature), {
    dkLen: 64,
    personalization: encoder.encode(KEY_ROOT_PERSONALIZATION),
  });
}

/**
 * The check the proposal asks for before a signature becomes a key root: the wallet signed twice with the same
 * result (a signer with random nonces would lose the keys on the next sign-in) and the signer is the connected account.
 */
export async function verifyKeyRootSignatures(params: {
  address: Address;
  chainId: bigint | number;
  signatures: readonly [Hex, Hex];
}): Promise<void> {
  const [first, second] = params.signatures;
  if (!bytesEqual(parseKeyRootSignature(first), parseKeyRootSignature(second))) {
    throw new Error(
      'the wallet gave two different signatures for the same message; its keys would not be recoverable',
    );
  }
  const signer = await recoverTypedDataAddress({
    ...keyRootTypedData(params.chainId),
    signature: first,
  });
  if (!isAddressEqual(signer, params.address)) {
    throw new Error('the key-root signature is not from the connected account');
  }
}

/** Keys that see incoming notes and spends but cannot spend (the full viewing key of key-hierarchy.md 4.2). */
export interface ViewingKeys {
  chain: ChainRef;
  /** ok = H(MOOR/v1/owner; A.u, A.v, nk), behind every address's owner_d. */
  ownerKey: bigint;
  /** Incoming viewing scalar on E: pk_d = [ivk] g_d, and the trial-decryption key. */
  ivk: bigint;
  /** Outgoing viewing key: recovers the notes this account sent. */
  ovk: Uint8Array;
  nk: bigint;
}

export interface ShieldedKeys extends ViewingKeys {
  account: number;
  spending: SpendingKey;
}

/**
 * sk per (chain, account) as key-hierarchy.md 3.1, ask and nk as 3.2, then the viewing side of 4.2:
 * vr = PRF("MOOR/v1/kdf/vr", sk)[0..32], ivk = PRF("MOOR/v1/kdf/ivk", vr) as a nonzero ristretto255 scalar,
 * ovk = PRF("MOOR/v1/kdf/ovk", vr)[0..32].
 */
export function deriveShieldedKeys(m: Uint8Array, chain: ChainRef, account = 0): ShieldedKeys {
  const sk = deriveAccountKey(m, chain.chainFamily, chain.chainId, account);
  const spending = deriveSpendingKey(sk);
  const vr = prf('MOOR/v1/kdf/vr', sk).slice(0, 32);
  return {
    chain,
    account,
    spending,
    nk: spending.nk,
    ownerKey: ownerKey(spending),
    ivk: nonzeroScalar(prf('MOOR/v1/kdf/ivk', vr)),
    ovk: prf('MOOR/v1/kdf/ovk', vr).slice(0, 32),
  };
}

/** What a payer needs to send to one of this account's addresses (the decoded MOOR address). */
export interface PaymentAddress {
  chain: ChainRef;
  /** 11 bytes, fresh and uniformly random for every counterparty, request and deposit. */
  diversifier: Uint8Array;
  /** pk_d = [ivk] g_d on ristretto255, encoded. */
  pkD: Uint8Array;
  /** owner_d = H(MOOR/v1/owner-d; ok, d), written as the owner of every note sent to this address. */
  ownerD: bigint;
}

/**
 * A fresh address (O4, ADR-0009 decision 1). The diversifier is random rather than a counter, so a restore or a
 * second device can never hand out an address already given to someone else (key-hierarchy.md 4.2); one ivk still
 * finds notes sent to every address, so nothing about the address has to be stored.
 */
export function newPaymentAddress(
  keys: Pick<ViewingKeys, 'chain' | 'ownerKey' | 'ivk'>,
  diversifier: Uint8Array = randomBytes(DIVERSIFIER_BYTES),
): PaymentAddress {
  if (diversifier.length !== DIVERSIFIER_BYTES) {
    throw new RangeError(`a diversifier is ${DIVERSIFIER_BYTES} bytes`);
  }
  return {
    chain: keys.chain,
    diversifier: Uint8Array.from(diversifier),
    pkD: diversifiedBase(keys.chain, diversifier).multiply(keys.ivk).toRawBytes(),
    ownerD: diversifiedOwner(keys.ownerKey, diversifierToField(diversifier)),
  };
}

/** Recomputes pk_d and owner_d from the account's keys: the self-check before an address is shown (proposal T3). */
export function isOwnAddress(
  keys: Pick<ViewingKeys, 'chain' | 'ownerKey' | 'ivk'>,
  address: PaymentAddress,
): boolean {
  if (address.chain.chainFamily !== keys.chain.chainFamily) return false;
  if (address.chain.chainId !== keys.chain.chainId) return false;
  const expected = newPaymentAddress(keys, address.diversifier);
  return bytesEqual(expected.pkD, address.pkD) && expected.ownerD === address.ownerD;
}
