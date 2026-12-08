import { describe, expect, it } from 'vitest';

import { tsconfigPresets } from '../src/index';

describe('tsconfig presets', () => {
  it('points every preset at a file exported by this package', () => {
    for (const path of Object.values(tsconfigPresets)) {
      expect(path).toMatch(/^@moor\/config\/tsconfig\/[a-z]+\.json$/);
    }
  });
});
