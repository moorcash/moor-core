import { describe, expect, it } from 'vitest';

import { groupHash } from '../src/lib/ceremony';

describe('ceremony page helpers', () => {
  it('shows a contribution hash in four groups of 32 hex digits, as snarkjs prints it', () => {
    const hash = 'a'.repeat(32) + 'b'.repeat(32) + 'c'.repeat(32) + 'd'.repeat(32);
    expect(groupHash(hash)).toBe(
      `${'a'.repeat(32)} ${'b'.repeat(32)} ${'c'.repeat(32)} ${'d'.repeat(32)}`,
    );
  });
});
