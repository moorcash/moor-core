import {
  DIVERSIFIER_BYTES,
  ESK_EXPAND_DOMAIN,
  bigIntToBytesLE,
  bytesToBigIntBE,
  bytesToBigIntLE,
  diversifiedOwner,
  diversifierToField,
  isFieldElement,
  noteCommitment,
  prfExpandRho,
} from '@moor/circuits';
import type { Note } from '@moor/circuits';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { blake2b } from '@noble/hashes/blake2';
import { keccak_256 } from '@noble/hashes/sha3';

import { bytesEqual, concatBytes } from './bytes';
import type { ChainRef } from './chain';
import {
  GROUP_ELEMENT_BYTES,
  GROUP_ORDER,
  decodeGroupElement,
  diversifiedBase,
  nonzeroScalar,
} from './group';
import type { PaymentAddress, ViewingKeys } from './keys';

/**
 * Note plaintext (proposal T3, layout L-full of key-hierarchy.md 5.4 with a u128 value and a fixed memo), version 2
 * with the note's blinded deposit label (ADR-0034 C4), 188 bytes:
 *   version 2 || d 11 || value 16 (LE) || asset_id 32 (LE) || rseed 32 || label 32 (LE) || memo 64
 * The recipient cannot recompute the label (it hides the source deposit) but needs it to spend the note.
 * rho is not sent: the circuit fixes it from the transaction's nullifiers, which are public, so the recipient
 * recomputes it. rcm and esk both come from rseed and rho, so a payer cannot pick an epk unrelated to the note.
 *
 * Ciphertext, the same size for every output, dummies included:
 *   epk 32 || AEAD(note key, plaintext) 188 + 16 || AEAD(outgoing key, esk || pk_d || owner_d) 96 + 16 = 348
 * No view tag: ADR-0010 has not ruled on one, so every output is trial-decrypted.
 */
export const NOTE_PLAINTEXT_VERSION = 2;
export const MEMO_BYTES = 64;
const AEAD_TAG_BYTES = 16;
const NOTE_PLAINTEXT_BYTES = 1 + DIVERSIFIER_BYTES + 16 + 32 + 32 + 32 + MEMO_BYTES;
const OUT_PLAINTEXT_BYTES = 32 + GROUP_ELEMENT_BYTES + 32;
const NOTE_CIPHERTEXT_BYTES = NOTE_PLAINTEXT_BYTES + AEAD_TAG_BYTES;
const OUT_CIPHERTEXT_BYTES = OUT_PLAINTEXT_BYTES + AEAD_TAG_BYTES;
export const CIPHERTEXT_BYTES = GROUP_ELEMENT_BYTES + NOTE_CIPHERTEXT_BYTES + OUT_CIPHERTEXT_BYTES;

/** Each key encrypts exactly one message (a fresh esk per note, a distinct cm per outgoing key), so a zero nonce is safe. */
const NONCE = new Uint8Array(12);
const encoder = new TextEncoder();
const NOTE_KDF_PERSONALIZATION = encoder.encode('MOOR_v1_NoteKDF_');
const OUT_KDF_PERSONALIZATION = encoder.encode('MOOR_v1_OutKey__');

/** esk = PRF^expand(rseed, 0x04 || rho) as a nonzero ristretto255 scalar (MOOR's PRF with domain byte 0x04). */
export function ephemeralSecret(rseed: Uint8Array, rho: bigint): bigint {
  return nonzeroScalar(prfExpandRho(rseed, ESK_EXPAND_DOMAIN, rho));
}

/** key = BLAKE2b-256(personal "MOOR_v1_NoteKDF_", [esk] pk_d || epk), the proposal's KDF with a 16-byte label. */
function noteKey(shared: Uint8Array, epk: Uint8Array): Uint8Array {
  return blake2b(concatBytes(shared, epk), {
    dkLen: 32,
    personalization: NOTE_KDF_PERSONALIZATION,
  });
}

/** ock = BLAKE2b-256(personal "MOOR_v1_OutKey__", ovk || cm (32 B LE) || epk), the outgoing cipher key. */
function outgoingKey(ovk: Uint8Array, commitment: bigint, epk: Uint8Array): Uint8Array {
  return blake2b(concatBytes(ovk, bigIntToBytesLE(commitment, 32), epk), {
    dkLen: 32,
    personalization: OUT_KDF_PERSONALIZATION,
  });
}

/** keccak256 of an output ciphertext: the value ExtData.ciphertextHashes carries and Pool.transact re-checks. */
export function ciphertextHash(ciphertext: Uint8Array): bigint {
  return bytesToBigIntBE(keccak_256(ciphertext));
}

function encodePlaintext(note: Note, diversifier: Uint8Array, memo: Uint8Array): Uint8Array {
  return concatBytes(
    Uint8Array.of(NOTE_PLAINTEXT_VERSION),
    diversifier,
    bigIntToBytesLE(note.value, 16),
    bigIntToBytesLE(note.assetId, 32),
    note.rseed,
    bigIntToBytesLE(note.label, 32),
    memo,
  );
}

export interface EncryptNoteParams {
  /** The output note with its circuit-fixed rho (from buildJoinSplit or outputRho). */
  note: Note;
  recipient: PaymentAddress;
  domain: bigint;
  /** The sender's outgoing viewing key. */
  ovk: Uint8Array;
  /** Up to MEMO_BYTES bytes, zero-padded; every ciphertext has the same length whatever the memo. */
  memo?: Uint8Array;
}

export function encryptNote(params: EncryptNoteParams): Uint8Array {
  const { note, recipient, domain, ovk } = params;
  const memo = new Uint8Array(MEMO_BYTES);
  if (params.memo !== undefined) {
    if (params.memo.length > MEMO_BYTES)
      throw new RangeError(`a memo is at most ${MEMO_BYTES} bytes`);
    memo.set(params.memo);
  }
  if (note.owner !== recipient.ownerD)
    throw new Error('the note is not owned by the recipient address');
  const pkD = decodeGroupElement(recipient.pkD);
  if (pkD === undefined) throw new Error('the recipient pk_d is not a valid key');

  const esk = ephemeralSecret(note.rseed, note.rho);
  const epk = diversifiedBase(recipient.chain, recipient.diversifier).multiply(esk).toRawBytes();
  const encrypted = chacha20poly1305(noteKey(pkD.multiply(esk).toRawBytes(), epk), NONCE).encrypt(
    encodePlaintext(note, recipient.diversifier, memo),
  );
  const outgoing = chacha20poly1305(
    outgoingKey(ovk, noteCommitment(domain, note), epk),
    NONCE,
  ).encrypt(concatBytes(bigIntToBytesLE(esk, 32), recipient.pkD, bigIntToBytesLE(note.owner, 32)));
  return concatBytes(epk, encrypted, outgoing);
}

/**
 * The ciphertext of a swap's surplus note, made before the swap, when its value is not known yet: the plaintext
 * carries value 0, and the scanner takes the value from SurplusNoteCommitted (`OpenContext.value`). The outgoing part
 * is keyed to the value-0 commitment, so `decryptOutgoing` does not open it; the surplus is always the sender's own.
 */
export function encryptSurplusNote(
  params: Omit<EncryptNoteParams, 'note' | 'memo'> & {
    note: Omit<Note, 'value'>;
  },
): Uint8Array {
  return encryptNote({ ...params, note: { ...params.note, value: 0n } });
}

export interface DecryptedNote {
  note: Note;
  /** The diversifier of the address the note was sent to, taken from the plaintext and checked against epk. */
  diversifier: Uint8Array;
  memo: Uint8Array;
}

interface OpenContext {
  chain: ChainRef;
  domain: bigint;
  /** rho of this output: outputRho(transaction nullifiers, output index). */
  rho: bigint;
  /** The commitment the pool published for this output. */
  commitment: bigint;
  /**
   * The value the pool set after the ciphertext was made: a swap's surplus note, whose value is known only once the
   * router has paid (ADR-0030 P5). Its plaintext carries value 0 and the note takes this value instead.
   */
  value?: bigint;
}

function split(ciphertext: Uint8Array) {
  if (ciphertext.length !== CIPHERTEXT_BYTES) return undefined;
  return {
    epk: ciphertext.subarray(0, GROUP_ELEMENT_BYTES),
    encrypted: ciphertext.subarray(
      GROUP_ELEMENT_BYTES,
      GROUP_ELEMENT_BYTES + NOTE_CIPHERTEXT_BYTES,
    ),
    outgoing: ciphertext.subarray(GROUP_ELEMENT_BYTES + NOTE_CIPHERTEXT_BYTES),
  };
}

function tryDecrypt(key: Uint8Array, data: Uint8Array): Uint8Array | undefined {
  try {
    return chacha20poly1305(key, NONCE).decrypt(data);
  } catch {
    return undefined;
  }
}

/**
 * Rebuilds the note from a decrypted plaintext and applies the re-checks of key-hierarchy.md 5.4 with d taken
 * from the plaintext: epk == [esk] g_d (so a payer cannot encrypt to one address while naming another), the owner
 * matches, and the recomputed commitment equals the published one. Anything else is not this note.
 */
function openPlaintext(
  plaintext: Uint8Array,
  epk: Uint8Array,
  owner: (diversifier: Uint8Array) => bigint,
  context: OpenContext,
): DecryptedNote | undefined {
  if (plaintext.length !== NOTE_PLAINTEXT_BYTES || plaintext[0] !== NOTE_PLAINTEXT_VERSION) {
    return undefined;
  }
  let offset = 1;
  const take = (n: number) => plaintext.slice(offset, (offset += n));
  const diversifier = take(DIVERSIFIER_BYTES);
  const plaintextValue = bytesToBigIntLE(take(16));
  const assetId = bytesToBigIntLE(take(32));
  const rseed = take(32);
  const label = bytesToBigIntLE(take(32));
  const memo = take(MEMO_BYTES);
  if (!isFieldElement(assetId) || !isFieldElement(label)) return undefined;
  if (context.value !== undefined && plaintextValue !== 0n) return undefined;
  const value = context.value ?? plaintextValue;

  const esk = ephemeralSecret(rseed, context.rho);
  const expectedEpk = diversifiedBase(context.chain, diversifier).multiply(esk).toRawBytes();
  if (!bytesEqual(expectedEpk, epk)) return undefined;
  const note: Note = { value, assetId, owner: owner(diversifier), rho: context.rho, rseed, label };
  if (noteCommitment(context.domain, note) !== context.commitment) return undefined;
  return { note, diversifier, memo };
}

/** Trial decryption with the incoming viewing key; undefined unless the output is a valid note to this account. */
export function decryptNote(
  ciphertext: Uint8Array,
  keys: Pick<ViewingKeys, 'chain' | 'ivk' | 'ownerKey'>,
  context: Omit<OpenContext, 'chain'>,
): DecryptedNote | undefined {
  const parts = split(ciphertext);
  if (parts === undefined) return undefined;
  const epk = decodeGroupElement(parts.epk);
  if (epk === undefined) return undefined;
  const plaintext = tryDecrypt(
    noteKey(epk.multiply(keys.ivk).toRawBytes(), parts.epk),
    parts.encrypted,
  );
  if (plaintext === undefined) return undefined;
  return openPlaintext(
    plaintext,
    parts.epk,
    (d) => diversifiedOwner(keys.ownerKey, diversifierToField(d)),
    { ...context, chain: keys.chain },
  );
}

export interface DecryptedOutgoing extends DecryptedNote {
  recipient: PaymentAddress;
}

/** Recovers a note this account sent (to anyone, change included) with its outgoing viewing key. */
export function decryptOutgoing(
  ciphertext: Uint8Array,
  keys: Pick<ViewingKeys, 'chain' | 'ovk'>,
  context: Omit<OpenContext, 'chain'>,
): DecryptedOutgoing | undefined {
  const parts = split(ciphertext);
  if (parts === undefined) return undefined;
  const out = tryDecrypt(outgoingKey(keys.ovk, context.commitment, parts.epk), parts.outgoing);
  if (out === undefined) return undefined;
  const esk = bytesToBigIntLE(out.subarray(0, 32));
  const pkDBytes = out.slice(32, 32 + GROUP_ELEMENT_BYTES);
  const ownerD = bytesToBigIntLE(out.subarray(32 + GROUP_ELEMENT_BYTES));
  const pkD = decodeGroupElement(pkDBytes);
  if (pkD === undefined || esk === 0n || esk >= GROUP_ORDER || !isFieldElement(ownerD)) {
    return undefined;
  }
  const plaintext = tryDecrypt(noteKey(pkD.multiply(esk).toRawBytes(), parts.epk), parts.encrypted);
  if (plaintext === undefined) return undefined;
  const opened = openPlaintext(plaintext, parts.epk, () => ownerD, {
    ...context,
    chain: keys.chain,
  });
  if (opened === undefined) return undefined;
  return {
    ...opened,
    recipient: { chain: keys.chain, diversifier: opened.diversifier, pkD: pkDBytes, ownerD },
  };
}
