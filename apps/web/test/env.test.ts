import { describe, expect, it } from 'vitest';

import { env } from '../src/env';

describe('web env', () => {
  it('parses a valid API URL', () => {
    expect(() => new URL(env.VITE_API_BASE_URL)).not.toThrow();
  });
});
