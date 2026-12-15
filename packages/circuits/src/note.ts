import { blake2b } from '@noble/hashes/blake2';
import { sha256 } from '@noble/hashes/sha2';

import { BLS12_381_R, assertFieldElement } from './field';
import { hash, tag } from './hash';
import { JUBJUB_ORDER, spendValidatingKey } from './jubjub';

/** Domain tags of the join-split (hash-and-tree.md 5.2 registry; owner-d from private-address.md 3.4). */
export const NOTE_COMMITMENT_TAG = tag('MOOR/v1/note-cm');
/** Provisional label: ADR-0030 P2 names the tag "note-owner"; the 5.2 registry does not list it yet. */
export const NOTE_OWNER_TAG = tag('MOOR/v1/note-owner');
export const NULLIFIER_TAG = tag('MOOR/v1/nf');
export const OWNER_KEY_TAG = tag('MOOR/v1/owner');
export const OWNER_D_TAG = tag('MOOR/v1/owner-d');
export const RHO_TAG = tag('MOOR/v1/rho');
export const LABEL_TAG = tag('MOOR/v1/label');
export const LABEL_MIX_TAG = tag('MOOR/v1/label-mix');

/** Note values are u128 (ADR-0022 D5). */
export const VALUE_BITS = 128;
export const MAX_VALUE = (1n << 128n) - 1n;

/** Added to a zero-value dummy's position in its nullifier: 2^DEPTH, above every leaf index. */
export const DUMMY_POSITION_OFFSET = 1n << 32n;

/** Diversifiers are 11 bytes (proposal T3), read little-endian into a field element. */
export const DIVERSIFIER_BYTES = 11;

export const CHAIN_FAMILY_EVM = 1;
export const CHAIN_FAMILY_SOLANA = 2;

const encoder = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function bytesToBigIntBE(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

export function bytesToBigIntLE(bytes: Uint8Array): bigint {
  return bytesToBigIntBE(Uint8Array.from(bytes).reverse());
}

export function bigIntToBytesBE(value: bigint, length: number): Uint8Array {
  if (value < 0n || value >= 1n << BigInt(8 * length)) {
    throw new RangeError(`value does not fit in ${length} bytes`);
  }
  const out = new Uint8Array(length);
  let v = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function bigIntToBytesLE(value: bigint, length: number): Uint8Array {
  return bigIntToBytesBE(value, length).reverse();
}

/**
 * The last 31 bytes of SHA-256(label || chain_family || chain_id (32 B BE) || item (32 B)), so the result is below
 * 2^248 < r (hash-and-tree.md 5.3). Used for the domain D and for asset ids.
 */
function chainScopedId(
  label: string,
  chainFamily: number,
  chainId: bigint,
  item: Uint8Array,
): bigint {
  if (item.length !== 32) throw new RangeError('item must be 32 bytes');
  const digest = sha256(
    concat(encoder.encode(label), Uint8Array.of(chainFamily), bigIntToBytesBE(chainId, 32), item),
  );
  return bytesToBigIntBE(digest.subarray(1));
}

/** Domain D for one pool on one chain (hash-and-tree.md 5.3); the verifier supplies it from immutable config. */
export function domainValue(chainFamily: number, chainId: bigint, poolId: Uint8Array): bigint {
  return chainScopedId('MOOR/v1/domain', chainFamily, chainId, poolId);
}

/** asset_id = SHA-256("MOOR/v1/asset" || chain_family || chain_id || token (32 B, left-padded))[1..32]. */
export function assetIdOf(chainFamily: number, chainId: bigint, token: Uint8Array): bigint {
  const padded = new Uint8Array(32);
  padded.set(token, 32 - token.length);
  return chainScopedId('MOOR/v1/asset', chainFamily, chainId, padded);
}

/** The chain's native coin is the token "address zero" (an assumption of this package, see the README). */
export function nativeAssetId(chainFamily: number, chainId: bigint): bigint {
  return assetIdOf(chainFamily, chainId, new Uint8Array(32));
}

export interface SpendingKey {
  ask: bigint;
  nk: bigint;
}

/** PRF(label, x) = BLAKE2b-512("MOOR_v1_KDF_____", label || 0x00 || x) (key-hierarchy.md 3.1), the 64 raw bytes. */
export function prf(label: string, x: Uint8Array): Uint8Array {
  return blake2b(concat(encoder.encode(label), Uint8Array.of(0), x), {
    dkLen: 64,
    personalization: encoder.encode('MOOR_v1_KDF_____'),
  });
}

/** PRF read little-endian, the form every scalar reduction below starts from. */
function kdf(label: string, x: Uint8Array): bigint {
  return bytesToBigIntLE(prf(label, x));
}

/** The scalar reductions of hash-and-tree.md 5.6: ask in [1, r_J), nk mod r; 512 bits keep the bias negligible. */
function spendingKeyFrom(x: Uint8Array): SpendingKey {
  return {
    ask: (kdf('MOOR/v1/kdf/ask', x) % (JUBJUB_ORDER - 1n)) + 1n,
    nk: kdf('MOOR/v1/kdf/nk', x) % BLS12_381_R,
  };
}

/**
 * Per-chain account key (key-hierarchy.md 3.1, root under ADR-0012 D5 as accepted by ADR-0022 D2):
 * sk = BLAKE2b-256("MOOR_v1_Acct____", m || chain_family || chain_id (32 B BE) || account (4 B LE)).
 * `m` is the 64-byte root; deriving it from the wallet signature is outside this package.
 */
export function deriveAccountKey(
  m: Uint8Array,
  chainFamily: number,
  chainId: bigint,
  account: number,
): Uint8Array {
  if (m.length !== 64) throw new RangeError('m must be 64 bytes');
  if (!Number.isInteger(account) || account < 0 || account >= 2 ** 32) {
    throw new RangeError('account must be a u32');
  }
  return blake2b(
    concat(
      m,
      Uint8Array.of(chainFamily),
      bigIntToBytesBE(chainId, 32),
      bigIntToBytesLE(BigInt(account), 4),
    ),
    { dkLen: 32, personalization: encoder.encode('MOOR_v1_Acct____') },
  );
}

/** ask = PRF("MOOR/v1/kdf/ask", sk) mod (r_J - 1) + 1 and nk = PRF("MOOR/v1/kdf/nk", sk) mod r (key-hierarchy.md 3.2). */
export function deriveSpendingKey(sk: Uint8Array): SpendingKey {
  if (sk.length !== 32) throw new RangeError('sk must be 32 bytes');
  return spendingKeyFrom(sk);
}

/**
 * The superseded hash-and-tree.md 5.6 form, PRF over seed || chain_family || chain_id with no account key. Kept
 * only so the tests can match bench/hash-vectors/vectors.json; wallets use deriveAccountKey and deriveSpendingKey.
 */
export function deriveSpendingKeyHt56(
  seed: Uint8Array,
  chainFamily: number,
  chainId: bigint,
): SpendingKey {
  return spendingKeyFrom(concat(seed, Uint8Array.of(chainFamily), bigIntToBytesBE(chainId, 32)));
}

/** ok = H(MOOR/v1/owner; A.u, A.v, nk): binds nk to the spend key (owner model O4, ADR-0009 U1 fix). */
export function ownerKey(key: SpendingKey): bigint {
  const a = spendValidatingKey(key.ask);
  return hash(OWNER_KEY_TAG, [a.u, a.v, assertFieldElement(key.nk, 'nk')]);
}

export function diversifierToField(d: Uint8Array): bigint {
  if (d.length !== DIVERSIFIER_BYTES)
    throw new RangeError(`diversifier must be ${DIVERSIFIER_BYTES} bytes`);
  return bytesToBigIntLE(d);
}

/** owner_d = H(MOOR/v1/owner-d; ok, d): the owner field of every note sent to the address with diversifier d. */
export function diversifiedOwner(ok: bigint, diversifier: bigint): bigint {
  return hash(OWNER_D_TAG, [ok, assertFieldElement(diversifier, 'diversifier')]);
}

export interface Note {
  value: bigint;
  assetId: bigint;
  owner: bigint;
  rho: bigint;
  /** 32 random bytes from the sender; rcm (and, outside this package, esk) are derived from it with rho. */
  rseed: Uint8Array;
  /** The blinded deposit label the note carries inside P (ADR-0034 C3). */
  label: bigint;
}

/** Domain bytes of PRF^expand over (rseed, rho), rcm 0x05, and esk 0x04 for note encryption. */
export const RCM_EXPAND_DOMAIN = 5;
export const ESK_EXPAND_DOMAIN = 4;

/**
 * rcm = BLAKE2b-512("MOOR_v1_ExpandSd", rseed || 0x05 || rho (32 B LE)) read little-endian, mod r: a
 * PRF^expand form with rho in the input (the standard), so the recipient can re-derive rcm and reject a note whose
 * commitment does not open.
 */
export function noteRcm(rseed: Uint8Array, rho: bigint): bigint {
  return bytesToBigIntLE(prfExpandRho(rseed, RCM_EXPAND_DOMAIN, rho)) % BLS12_381_R;
}

/** PRF^expand(rseed, domain || rho (32 B LE)) = BLAKE2b-512("MOOR_v1_ExpandSd", rseed || domain || rho), raw bytes. */
export function prfExpandRho(rseed: Uint8Array, domain: number, rho: bigint): Uint8Array {
  if (rseed.length !== 32) throw new RangeError('rseed must be 32 bytes');
  return blake2b(
    concat(rseed, Uint8Array.of(domain), bigIntToBytesLE(assertFieldElement(rho, 'rho'), 32)),
    { dkLen: 64, personalization: encoder.encode('MOOR_v1_ExpandSd') },
  );
}

function assertValue(value: bigint): bigint {
  if (value < 0n || value > MAX_VALUE) throw new RangeError('note value must be a u128');
  return value;
}

/**
 * P = H(MOOR/v1/note-owner; owner, rho, rcm, label) (ADR-0030 P2, ADR-0034 C3): the part of a note commitment that
 * hides its owner and label. A contract that is given P can finish the note with a value it learns later (the swap
 * surplus note) without learning either.
 */
export function noteOwnerCommitment(
  owner: bigint,
  rho: bigint,
  rcm: bigint,
  label: bigint,
): bigint {
  return hash(NOTE_OWNER_TAG, [
    assertFieldElement(owner, 'owner'),
    assertFieldElement(rho, 'rho'),
    assertFieldElement(rcm, 'rcm'),
    assertFieldElement(label, 'label'),
  ]);
}

/**
 * The label of a deposit's outputs, H(MOOR/v1/label; D, nf_0, s) (ADR-0034 C3, L1b). `nf0` is the deposit's first
 * nullifier, which never repeats; the depositor's secret `s` keeps the label from being recomputed from public data.
 */
export function depositLabel(domain: bigint, nf0: bigint, secret: bigint): bigint {
  return hash(LABEL_TAG, [
    assertFieldElement(domain, 'domain'),
    assertFieldElement(nf0, 'nf0'),
    assertFieldElement(secret, 'secret'),
  ]);
}

/** H(MOOR/v1/label-mix; a, b): the label of notes made from two different sources, which no set is expected to hold. */
export function mixLabel(a: bigint, b: bigint): bigint {
  return hash(LABEL_MIX_TAG, [assertFieldElement(a, 'a'), assertFieldElement(b, 'b')]);
}

/**
 * The label a transaction gives its main outputs, as the circuit computes it: the common label of its real main
 * inputs (mixed if they differ), mixed with the deposit label if it also deposits; the deposit label alone when no
 * main input is real.
 */
export function mainOutputLabel(
  realLabels: readonly bigint[],
  isDeposit: boolean,
  depositLabelValue: bigint,
): bigint {
  if (realLabels.length === 0) return depositLabelValue;
  const [a, b] = realLabels;
  const fromInputs = b === undefined || a === b ? a! : mixLabel(a!, b);
  return isDeposit ? mixLabel(fromInputs, depositLabelValue) : fromInputs;
}

/** cm = H(MOOR/v1/note-cm; D, value, asset_id, P), from P as noteOwnerCommitment computes it. */
export function noteCommitmentFromOwner(
  domain: bigint,
  value: bigint,
  assetId: bigint,
  ownerCommitment: bigint,
): bigint {
  return hash(NOTE_COMMITMENT_TAG, [
    assertFieldElement(domain, 'domain'),
    assertValue(value),
    assertFieldElement(assetId, 'assetId'),
    assertFieldElement(ownerCommitment, 'ownerCommitment'),
  ]);
}

/** cm = H(MOOR/v1/note-cm; D, value, asset_id, H(MOOR/v1/note-owner; owner, rho, rcm, label)) (ADR-0030 P2). */
export function noteCommitment(domain: bigint, note: Note): bigint {
  return noteCommitmentFromOwner(
    domain,
    note.value,
    note.assetId,
    noteOwnerCommitment(note.owner, note.rho, noteRcm(note.rseed, note.rho), note.label),
  );
}

function nullifierAt(domain: bigint, nk: bigint, rho: bigint, position: bigint): bigint {
  return hash(NULLIFIER_TAG, [
    assertFieldElement(domain, 'domain'),
    assertFieldElement(nk, 'nk'),
    assertFieldElement(rho, 'rho'),
    position,
  ]);
}

function assertPosition(position: bigint): bigint {
  if (position < 0n || position >= 1n << 32n) throw new RangeError('position must be below 2^32');
  return position;
}

/** nf = H(MOOR/v1/nf; D, nk, rho, position), position the leaf index the path bits encode (proposal T2). */
export function nullifier(domain: bigint, nk: bigint, rho: bigint, position: bigint): bigint {
  return nullifierAt(domain, nk, rho, assertPosition(position));
}

/**
 * Nullifier of a zero-value dummy input: the position is offset by 2^32, which no leaf has, so a dummy can never
 * publish the nullifier of a real note (the circuit's isDummy offset in SpendNote).
 */
export function dummyNullifier(domain: bigint, nk: bigint, rho: bigint, position: bigint): bigint {
  return nullifierAt(domain, nk, rho, assertPosition(position) + DUMMY_POSITION_OFFSET);
}

/** The nullifier the circuit computes for an input of this value: a dummy's when the value is 0. */
export function spendNullifier(
  domain: bigint,
  nk: bigint,
  note: Pick<Note, 'value' | 'rho'>,
  position: bigint,
): bigint {
  return note.value === 0n
    ? dummyNullifier(domain, nk, note.rho, position)
    : nullifier(domain, nk, note.rho, position);
}

/**
 * rho of output j = H(MOOR/v1/rho; nf_1, nf_2, nf_fee, j), j = 0 to 4 for the outputs of a proof. The proposal's
 * H(nf_1, nf_2, j) extended with the fee lane's nullifier; four inputs cost the same two permutations as three.
 */
export function outputRho(nullifiers: readonly [bigint, bigint, bigint], index: number): bigint {
  return hash(RHO_TAG, [
    ...nullifiers.map((nf, i) => assertFieldElement(nf, `nullifiers[${i}]`)),
    BigInt(index),
  ]);
}
