import { createHash } from 'node:crypto';

import { BLS12_381_R } from '../src/index';

/**
 * Field elements that look random but are the same on every run, so a failure can be replayed. The modular bias
 * of a 256-bit draw does not matter for a test.
 */
export function fieldElements(label: string, count: number): bigint[] {
  return Array.from({ length: count }, (_, i) => {
    const digest = createHash('sha256').update(`moor-circuits-test/${label}/${i}`).digest('hex');
    return BigInt(`0x${digest}`) % BLS12_381_R;
  });
}

export const EDGE_VALUES = [0n, 1n, BLS12_381_R - 1n];
