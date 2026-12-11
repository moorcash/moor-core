import { keccak_256 } from '@noble/hashes/sha3';

import { BLS12_381_R, mod } from './field';
import { bigIntToBytesBE, bytesToBigIntBE, MAX_VALUE } from './note';

/**
 * The transaction data the proof binds through one public input, ext_data_hash (proposal T4), instead of one
 * public input per field. Field order is the Solidity struct order; the contract must hash the same struct.
 */
export interface ExtData {
  /** Withdrawal recipient; zero when nothing leaves the pool. */
  recipient: bigint;
  /** Always zero: the binding is ANY and the fee goes to whoever submits (ADR-0017 decision 1). */
  relayer: bigint;
  /** Signed token amount: + on deposit, - (amount to the recipient) on withdrawal, 0 otherwise. */
  extAmount: bigint;
  /** Relayer fee, in the native coin, paid from the fee lane (ADR-0022 D8). */
  relayerFee: bigint;
  /** Native coin forwarded to a withdrawal recipient for gas, paid from the fee lane (ADR-0016 decision 4, D8). */
  refund: bigint;
  /** The 0.10% MOOR fee, in the main lane's asset (ADR-0017, ADR-0019 R1); zero unless withdrawing. */
  moorFee: bigint;
  /**
   * The 0.10% MOOR fee on the native coin the fee lane pays out (relayer fee and refund), from the fee lane. Zero when
   * the main lane is a native-coin withdrawal, whose `moorFee` already counts the relayer fee and refund. A Private
   * Swap always pays it, also when its input is the native coin (ADR-0030 P6).
   */
  feeLaneMoorFee: bigint;
  deadline: bigint;
  /**
   * The vault the public amount moves. Must be zero when the public amount is 0 (a send inside the pool), so a
   * relayed send never names its asset in calldata; when the public amount is non-zero, zero means the native coin.
   */
  token: bigint;
  /**
   * Hashes of the five output ciphertexts, main outputs 0 to 3 first, then the fee output, so a submitter cannot swap
   * them. Every output, dummies included, carries one (ADR-0026 W1, ADR-0030).
   */
  ciphertextHashes: readonly [bigint, bigint, bigint, bigint, bigint];
  /**
   * keccak256(abi.encode(SwapData)) on a Private Swap, zero for deposit, send and withdrawal (ADR-0030 P5). Its place
   * at the end of the struct is provisional: ADR-0030 leaves the exact ExtData layout open.
   */
  swapDataHash: bigint;
}

const ADDRESS_BOUND = 1n << 160n;
const WORD_BOUND = 1n << 256n;

function uintWord(value: bigint, bound: bigint, name: string): Uint8Array {
  if (value < 0n || value >= bound) throw new RangeError(`${name} out of range`);
  return bigIntToBytesBE(value, 32);
}

function intWord(value: bigint, name: string): Uint8Array {
  if (value < -(WORD_BOUND / 2n) || value >= WORD_BOUND / 2n) {
    throw new RangeError(`${name} does not fit in int256`);
  }
  return bigIntToBytesBE(value < 0n ? value + WORD_BOUND : value, 32);
}

/** abi.encode(ExtData): every field is static, so the encoding is the fields as 32-byte words, in order. */
export function encodeExtData(ext: ExtData): Uint8Array {
  const words = [
    uintWord(ext.recipient, ADDRESS_BOUND, 'recipient'),
    uintWord(ext.relayer, ADDRESS_BOUND, 'relayer'),
    intWord(ext.extAmount, 'extAmount'),
    uintWord(ext.relayerFee, WORD_BOUND, 'relayerFee'),
    uintWord(ext.refund, WORD_BOUND, 'refund'),
    uintWord(ext.moorFee, WORD_BOUND, 'moorFee'),
    uintWord(ext.feeLaneMoorFee, WORD_BOUND, 'feeLaneMoorFee'),
    uintWord(ext.deadline, WORD_BOUND, 'deadline'),
    uintWord(ext.token, ADDRESS_BOUND, 'token'),
    ...ext.ciphertextHashes.map((h, i) => uintWord(h, WORD_BOUND, `ciphertextHashes[${i}]`)),
    uintWord(ext.swapDataHash, WORD_BOUND, 'swapDataHash'),
  ];
  const out = new Uint8Array(32 * words.length);
  words.forEach((word, i) => out.set(word, 32 * i));
  return out;
}

/** keccak256(abi.encode(ExtData)) mod r, the value the contract recomputes and passes as a public input. */
export function extDataHash(ext: ExtData): bigint {
  return bytesToBigIntBE(keccak_256(encodeExtData(ext))) % BLS12_381_R;
}

/**
 * The main lane's signed public amount: extAmount - moorFee. A deposit gives +amount; a withdrawal gives
 * -(amount to the recipient + MOOR fee), both taken from the notes. The relayer fee, the refund and the fee lane's
 * MOOR fee are not in it: they leave through the fee lane in native coin (ADR-0022 D8).
 */
export function signedPublicAmount(ext: Pick<ExtData, 'extAmount' | 'moorFee'>): bigint {
  const amount = ext.extAmount - ext.moorFee;
  if (amount > MAX_VALUE || amount < -MAX_VALUE) {
    throw new RangeError('public amount must be below 2^128');
  }
  return amount;
}

/** The field encoding the circuit uses: x for x >= 0, r - |x| for x < 0. */
export function publicAmountField(amount: bigint): bigint {
  return mod(amount);
}

const MOOR_FEE_BPS = 10n;
const BPS = 10_000n;

/** The MOOR fee on an amount entered E: 0.10% of E to the nearest base unit, an exact half rounded up (ADR-0025). */
export function moorFeeOf(entered: bigint): bigint {
  if (entered < 0n) throw new RangeError('the amount entered cannot be negative');
  return (entered * MOOR_FEE_BPS + BPS / 2n) / BPS;
}

/**
 * The smallest fee f with f = moorFeeOf(paidOut + f): the fee is taken on the amount entered, which includes the fee
 * itself (ADR-0019 R1). For a few amounts the next fee up is consistent too; the contract accepts either and the
 * proof binds the one chosen.
 */
export function moorFeeOnTop(paidOut: bigint): bigint {
  let fee = 0n;
  for (;;) {
    const next = moorFeeOf(paidOut + fee);
    if (next === fee) return fee;
    fee = next;
  }
}

/**
 * The fee lane's MOOR fee for this ExtData, as the contract requires it. Every native coin the fee lane sends to a
 * 0x address pays 0.10%: E_fee = relayerFee + refund + feeLaneMoorFee. A native-coin withdrawal already counts the
 * relayer fee and refund in its main-lane E, so its fee lane pays none. A Private Swap (non-zero swapDataHash) gets no
 * such waiver, also when it spends the native coin: its swap fee covers only the amount entered (ADR-0030 P6).
 */
export function feeLaneMoorFeeFor(
  ext: Pick<ExtData, 'extAmount' | 'token' | 'relayerFee' | 'refund' | 'swapDataHash'>,
): bigint {
  const nativeWithdrawal = ext.extAmount < 0n && ext.token === 0n && ext.swapDataHash === 0n;
  if (nativeWithdrawal) return 0n;
  return moorFeeOnTop(ext.relayerFee + ext.refund);
}
