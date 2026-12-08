import { SecretInPayloadError, assertNoSecrets } from '@moor/shared';
import { describe, expect, it } from 'vitest';

import { Secret, SecretSerializationError, toApiPayload } from '../src/index';

const viewingKey = () => Secret.fromBytes('viewing-key', new Uint8Array([1, 2, 3]));

describe('secret containers', () => {
  it('cannot be serialized to JSON, even when nested', () => {
    expect(() => JSON.stringify(viewingKey())).toThrow(SecretSerializationError);
    expect(() => JSON.stringify({ data: [viewingKey()] })).toThrow(SecretSerializationError);
  });

  it('hides bytes from spread, entries, cloning and string conversion', () => {
    const key = viewingKey();
    expect(Object.values({ ...key })).not.toContainEqual(new Uint8Array([1, 2, 3]));
    expect(Object.entries(key).flat()).not.toContainEqual(new Uint8Array([1, 2, 3]));
    expect(String(key)).toBe('[Secret viewing-key]');
    expect(key.toString()).not.toMatch(/1,2,3/);
  });

  it('lends a copy of the bytes and wipes it afterwards', async () => {
    const key = viewingKey();
    let lent: Uint8Array | undefined;
    const sum = await key.use((bytes) => {
      lent = bytes;
      return bytes.reduce((a, b) => a + b, 0);
    });
    expect(sum).toBe(6);
    expect(lent).toEqual(new Uint8Array([0, 0, 0]));
    key.wipe();
    expect(await key.use((bytes) => [...bytes])).toEqual([0, 0, 0]);
  });
});

describe('API payload guard', () => {
  it('serializes ordinary payloads', () => {
    expect(toApiPayload({ amount: '5', kind: 'send' })).toBe('{"amount":"5","kind":"send"}');
  });

  it('does not compile when the payload type can hold a secret', () => {
    // @ts-expect-error a Secret can never be part of an API payload
    expect(() => toApiPayload({ amount: '5', note: viewingKey() })).toThrow(SecretInPayloadError);
  });

  it('catches secrets smuggled in through untyped values', () => {
    const untyped = JSON.parse('{"amount":"5"}') as Record<string, unknown>;
    untyped.innocent = viewingKey();
    expect(() => toApiPayload(untyped)).toThrow(SecretInPayloadError);
    expect(() => assertNoSecrets({ wrapper: { list: [viewingKey()] } })).toThrow(
      SecretInPayloadError,
    );
  });

  it('rejects key-like field names even when the value is a plain string', () => {
    expect(() => toApiPayload({ viewingKey: 'abcd' })).toThrow(SecretInPayloadError);
    expect(() => toApiPayload({ nested: { mnemonic: 'a b c' } })).toThrow(SecretInPayloadError);
  });
});
