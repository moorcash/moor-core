import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../src/index';

describe('loadConfig', () => {
  it('applies safe defaults', () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      MOOR_BUILD_TARGET: 'production',
      MOOR_ALLOW_MOCKS: false,
      API_HOST: '127.0.0.1',
      API_PORT: 8787,
      CORS_ORIGINS: ['http://localhost:5173'],
      TRUST_PROXY: false,
    });
  });

  it('splits and trims the CORS origin list', () => {
    const config = loadConfig({ CORS_ORIGINS: 'https://a.example, https://b.example ,' });
    expect(config.CORS_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
  });

  it('only enables mocks in production for the exact string "true"', () => {
    expect(loadConfig({ MOOR_ALLOW_MOCKS: 'true' }).MOOR_ALLOW_MOCKS).toBe(true);
    expect(() => loadConfig({ MOOR_ALLOW_MOCKS: 'yes' })).toThrow(ConfigError);
  });

  it('names every invalid variable without printing its value', () => {
    let error: unknown;
    try {
      loadConfig({
        API_PORT: '99999',
        CORS_ORIGINS: 'not a url',
        MOOR_BUILD_TARGET: 'staging-secret',
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as Error).message;
    expect(message).toContain('API_PORT');
    expect(message).toContain('CORS_ORIGINS');
    expect(message).toContain('MOOR_BUILD_TARGET');
    expect(message).not.toContain('staging-secret');
  });
});
