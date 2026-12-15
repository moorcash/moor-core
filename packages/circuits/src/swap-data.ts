import { keccak_256 } from '@noble/hashes/sha3';

import { bigIntToBytesBE, bytesToBigIntBE, MAX_VALUE } from './note';

/**
 * What a Private Swap binds beyond ExtData (ADR-0030 P5), through ExtData.swapDataHash. Field order is the Solidity
 * struct `Pool.SwapData`; the contract hashes the same struct. The layout is provisional: ADR-0030 leaves the exact
 * layout open until the circuit and contracts are frozen.
 */
export interface SwapData {
  /** Token of the output vault; 0 for the native coin. */
  tokenOut: bigint;
  /** The total of the in-proof output-asset notes (publicAmountOut), also the router's amountOutMinimum. */
  minOut: bigint;
  /** Uniswap v3 path: token (20 B) then (fee (3 B), token (20 B)) per hop; WETH stands in for the native coin. */
  path: Uint8Array;
  /** P of the user's surplus note, H(note-owner; owner, rho_s, rcm_s). */
  surplusP: bigint;
  /** keccak256 of the surplus note's ciphertext. */
  surplusCiphertextHash: bigint;
}

const ADDRESS_BOUND = 1n << 160n;
const WORD_BOUND = 1n << 256n;
const HEAD_WORDS = 5;

function word(value: bigint, bound: bigint, name: string): Uint8Array {
  if (value < 0n || value >= bound) throw new RangeError(`${name} out of range`);
  return bigIntToBytesBE(value, 32);
}

/**
 * abi.encode(SwapData). The struct holds `bytes`, so it is a dynamic tuple: one offset word (0x20) to the tuple, the
 * five head words (path as an offset from the tuple start), then the path's length and its bytes padded to 32.
 */
export function encodeSwapData(data: SwapData): Uint8Array {
  if (data.minOut > MAX_VALUE) throw new RangeError('minOut must be a u128');
  const paddedPath = Math.ceil(data.path.length / 32) * 32;
  const out = new Uint8Array(32 * (2 + HEAD_WORDS) + paddedPath);
  const words = [
    word(32n, WORD_BOUND, 'offset'),
    word(data.tokenOut, ADDRESS_BOUND, 'tokenOut'),
    word(data.minOut, WORD_BOUND, 'minOut'),
    word(BigInt(32 * HEAD_WORDS), WORD_BOUND, 'path offset'),
    word(data.surplusP, WORD_BOUND, 'surplusP'),
    word(data.surplusCiphertextHash, WORD_BOUND, 'surplusCiphertextHash'),
    word(BigInt(data.path.length), WORD_BOUND, 'path length'),
  ];
  words.forEach((w, i) => out.set(w, 32 * i));
  out.set(data.path, 32 * words.length);
  return out;
}

/** keccak256(abi.encode(SwapData)), the full 256-bit word ExtData.swapDataHash carries (not reduced mod r). */
export function swapDataHash(data: SwapData): bigint {
  return bytesToBigIntBE(keccak_256(encodeSwapData(data)));
}

/** A Uniswap v3 path: tokens[0], fees[0], tokens[1], ..., one fee per hop, each fee 3 bytes big-endian. */
export function encodeV3Path(tokens: readonly bigint[], fees: readonly number[]): Uint8Array {
  if (tokens.length < 2 || fees.length !== tokens.length - 1) {
    throw new RangeError('a path needs at least two tokens and one fee per hop');
  }
  const out = new Uint8Array(20 + 23 * fees.length);
  tokens.forEach((token, i) => {
    out.set(word(token, ADDRESS_BOUND, `tokens[${i}]`).subarray(12), 23 * i);
    if (i < fees.length) {
      const fee = fees[i]!;
      if (!Number.isInteger(fee) || fee < 0 || fee >= 1 << 24)
        throw new RangeError('fee must fit in 3 bytes');
      out.set(bigIntToBytesBE(BigInt(fee), 3), 23 * i + 20);
    }
  });
  return out;
}

/**
 * One hop of a SwapAdapter path (ADR-0047): a Uniswap v2 pair, a v3 pool with its fee tier, or a hook-less v4 pool
 * with its fee and tick spacing. `native` makes the hop's wrapped-native end the native coin in the v4 pool key.
 */
export type SwapHop =
  | { version: 2 }
  | { version: 3; fee: number }
  | { version: 4; fee: number; tickSpacing: number; native?: boolean }
  /** Arbitrary calls run in a RouteExecutor clone: `route` is abi.encode(Call[][]), the options tried in order. */
  | { version: 'calls'; route: Uint8Array };

const V2_HOP = 0x800000;
const V4_HOP = 0x900000;
const V4_NATIVE_HOP = 0xa00000;
const CALLS_HOP = 0xc00000;

/**
 * A SwapAdapter path: tokens[0], then per hop a 3-byte field, for v4 a 3-byte tick spacing (two's complement), for a
 * calls hop a 3-byte length and the encoded route, and the next token. An all-v3 route encodes exactly as
 * encodeV3Path.
 */
export function encodeSwapPath(tokens: readonly bigint[], hops: readonly SwapHop[]): Uint8Array {
  if (tokens.length < 2 || hops.length !== tokens.length - 1) {
    throw new RangeError('a path needs at least two tokens and one hop between each pair');
  }
  const parts: Uint8Array[] = [word(tokens[0]!, ADDRESS_BOUND, 'tokens[0]').subarray(12)];
  hops.forEach((hop, i) => {
    if (hop.version === 2) {
      parts.push(bigIntToBytesBE(BigInt(V2_HOP), 3));
    } else if (hop.version === 'calls') {
      if (hop.route.length === 0 || hop.route.length >= 1 << 24)
        throw new RangeError('a calls hop route must be 1 to 2^24 - 1 bytes');
      parts.push(bigIntToBytesBE(BigInt(CALLS_HOP), 3));
      parts.push(bigIntToBytesBE(BigInt(hop.route.length), 3));
      parts.push(hop.route);
    } else {
      if (!Number.isInteger(hop.fee) || hop.fee < 0 || hop.fee > 1_000_000)
        throw new RangeError('a pool fee is at most 1,000,000 (100%)');
      if (hop.version === 3) {
        parts.push(bigIntToBytesBE(BigInt(hop.fee), 3));
      } else {
        const { tickSpacing } = hop;
        if (!Number.isInteger(tickSpacing) || tickSpacing < 1 || tickSpacing > 32_767)
          throw new RangeError('a v4 tick spacing is between 1 and 32,767');
        parts.push(bigIntToBytesBE(BigInt((hop.native ? V4_NATIVE_HOP : V4_HOP) | hop.fee), 3));
        parts.push(bigIntToBytesBE(BigInt(tickSpacing), 3));
      }
    }
    parts.push(word(tokens[i + 1]!, ADDRESS_BOUND, `tokens[${i + 1}]`).subarray(12));
  });
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const SWAP_FEE_BPS = 20n;
const BPS = 10_000n;

/** The 0.20% swap fee on the amount entered E, to the nearest base unit, an exact half rounded up (ADR-0030 P6). */
export function swapFeeOf(entered: bigint): bigint {
  if (entered < 0n) throw new RangeError('the amount entered cannot be negative');
  return (entered * SWAP_FEE_BPS + BPS / 2n) / BPS;
}

/**
 * The smallest swap fee f with f = swapFeeOf(amountIn + f): E = amountIn + f is what leaves the input notes, the fee
 * included. The contract checks exactly this relation.
 */
export function swapFeeOnTop(amountIn: bigint): bigint {
  let fee = 0n;
  for (;;) {
    const next = swapFeeOf(amountIn + fee);
    if (next === fee) return fee;
    fee = next;
  }
}
