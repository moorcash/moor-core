import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../src/index';
import { PRODUCTION_WEB } from './helpers';

describe('loadConfig', () => {
  it('applies safe defaults', () => {
    expect(loadConfig(PRODUCTION_WEB)).toMatchObject({
      MOOR_BUILD_TARGET: 'production',
      MOOR_ALLOW_MOCKS: false,
      API_HOST: '127.0.0.1',
      API_PORT: 8787,
      TRUST_PROXY: false,
    });
    expect(loadConfig({ MOOR_BUILD_TARGET: 'preview' }).CORS_ORIGINS).toEqual([
      'http://localhost:5173',
    ]);
  });

  it('refuses the localhost web app defaults and plain http in a production build', () => {
    expect(() => loadConfig({})).toThrow(/SIWE_URI.*CORS_ORIGINS/);
    expect(() =>
      loadConfig({ ...PRODUCTION_WEB, CORS_ORIGINS: 'https://app.example,http://app.example' }),
    ).toThrow(/CORS_ORIGINS/);
    expect(() => loadConfig({ ...PRODUCTION_WEB, SIWE_URI: 'http://app.example' })).toThrow(
      /SIWE_URI/,
    );
    expect(() => loadConfig({ ...PRODUCTION_WEB, SIWE_URI: 'https://app.example/app' })).toThrow(
      /SIWE_URI/,
    );
  });

  it('splits and trims the CORS origin list', () => {
    const config = loadConfig({
      MOOR_BUILD_TARGET: 'preview',
      CORS_ORIGINS: 'https://a.example, https://b.example ,',
    });
    expect(config.CORS_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
  });

  it('only enables mocks in production for the exact string "true"', () => {
    expect(loadConfig({ ...PRODUCTION_WEB, MOOR_ALLOW_MOCKS: 'true' }).MOOR_ALLOW_MOCKS).toBe(true);
    expect(() => loadConfig({ ...PRODUCTION_WEB, MOOR_ALLOW_MOCKS: 'yes' })).toThrow(ConfigError);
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

  it('uses in-memory storage unless Postgres is chosen, and then needs a postgres URL', () => {
    expect(loadConfig(PRODUCTION_WEB).STORAGE_DRIVER).toBe('memory');
    expect(() => loadConfig({ STORAGE_DRIVER: 'postgres' })).toThrow(/DATABASE_URL/);
    const url = 'postgres://moor:local-only@localhost:5432/moor';
    expect(
      loadConfig({ ...PRODUCTION_WEB, STORAGE_DRIVER: 'postgres', DATABASE_URL: url }).DATABASE_URL,
    ).toBe(url);
  });

  it('rejects a non-Postgres DATABASE_URL without printing it', () => {
    let error: unknown;
    try {
      loadConfig({ STORAGE_DRIVER: 'postgres', DATABASE_URL: 'mysql://user:hunter2@db/moor' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain('DATABASE_URL');
    expect((error as Error).message).not.toContain('hunter2');
  });
});
