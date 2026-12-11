import { bigIntToBytesLE, bytesToBigIntLE } from '@moor/circuits';

import { bytesEqual } from './bytes';
import { MEMO_BYTES } from './encryption';

/**
 * Tag a follow-up send of a Private Swap (ADR-0030 P4) puts in the memo of its own change note, followed by the
 * swap's position (SwapRecord.position, 8 bytes LE). Only this account can read that memo, so the scanner can list the
 * send under its swap on any device without anything public linking the two. Provisional: ADR-0030 does not rule on
 * how the app shows or links follow-up sends.
 */
export const FOLLOW_UP_MEMO_TAG = new TextEncoder().encode('MOOR/v1/follow-up');
const POSITION_BYTES = 8;

export function followUpMemo(swapPosition: number): Uint8Array {
  if (!Number.isSafeInteger(swapPosition) || swapPosition < 0) {
    throw new RangeError('the swap position must be a leaf index');
  }
  const memo = new Uint8Array(FOLLOW_UP_MEMO_TAG.length + POSITION_BYTES);
  memo.set(FOLLOW_UP_MEMO_TAG);
  memo.set(bigIntToBytesLE(BigInt(swapPosition), POSITION_BYTES), FOLLOW_UP_MEMO_TAG.length);
  return memo;
}

/** The swap position a follow-up memo points to; undefined for any other memo. */
export function parseFollowUpMemo(memo: Uint8Array): number | undefined {
  const end = FOLLOW_UP_MEMO_TAG.length + POSITION_BYTES;
  if (
    memo.length !== MEMO_BYTES ||
    !bytesEqual(memo.subarray(0, FOLLOW_UP_MEMO_TAG.length), FOLLOW_UP_MEMO_TAG)
  ) {
    return undefined;
  }
  if (memo.subarray(end).some((b) => b !== 0)) return undefined;
  return Number(bytesToBigIntLE(memo.subarray(FOLLOW_UP_MEMO_TAG.length, end)));
}
