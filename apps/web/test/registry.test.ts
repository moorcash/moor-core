import { describe, expect, it } from 'vitest';

import { encodeAggregate3, decodeAggregate3, hexWord } from '../src/lib/onchain';
import { decodeAddresses, decodeRelayerInfo, feeUrl, parseFees } from '../src/lib/registry';

const token = '0x' + 'a'.repeat(40);

describe('relayer fee documents', () => {
  it('reads a well-formed document', () => {
    const doc = parseFees(
      JSON.stringify({ version: 1, fees: { '4663': { [token]: '3000000000000000' } } }),
    );
    expect(doc).toEqual({ '4663': { [token]: 3_000_000_000_000_000n } });
  });

  it('refuses anything off: wrong version, bad numbers, mixed-case addresses', () => {
    expect(parseFees(JSON.stringify({ version: 2, fees: {} }))).toBeNull();
    expect(parseFees(JSON.stringify({ version: 1, fees: { '1': { [token]: '-1' } } }))).toBeNull();
    expect(parseFees(JSON.stringify({ version: 1, fees: { '1': { [token]: 5 } } }))).toBeNull();
    expect(
      parseFees(JSON.stringify({ version: 1, fees: { '1': { ['0x' + 'A'.repeat(40)]: '1' } } })),
    ).toBeNull();
    expect(parseFees(JSON.stringify({ version: 1, fees: { '01': {} } }))).toBeNull();
    expect(parseFees('not json')).toBeNull();
  });

  it('builds the fee URL over https only, without credentials or query', () => {
    expect(feeUrl('https://relay.example/api/?x=1#y')).toBe('https://relay.example/api/fees');
    expect(feeUrl('http://relay.example')).toBeNull();
    expect(feeUrl('https://user:pw@relay.example')).toBeNull();
    expect(feeUrl('http://127.0.0.1:9000', true)).toBe('http://127.0.0.1:9000/fees');
  });
});

describe('registry ABI decoding', () => {
  it('decodes an address array', () => {
    const a = '1'.repeat(40);
    const b = '2'.repeat(40);
    const hex = '0x' + hexWord(32) + hexWord(2) + hexWord(a) + hexWord(b);
    expect(decodeAddresses(hex)).toEqual([`0x${a}`, `0x${b}`]);
  });

  it('decodes relayer info and rejects a URL with spaces', () => {
    const encode = (url: string) => {
      const bytes = [...url].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
      return (
        '0x' +
        hexWord(32) +
        hexWord(5 * 32) +
        hexWord(500) +
        hexWord(0) +
        hexWord(0) +
        hexWord(1) +
        hexWord(url.length) +
        bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0')
      );
    };
    expect(decodeRelayerInfo(encode('https://relay.example'))).toEqual({
      url: 'https://relay.example',
      staked: 500n,
      pending: 0n,
      unlockAt: 0n,
      registered: true,
    });
    expect(() => decodeRelayerInfo(encode('https://bad url'))).toThrow();
  });
});

describe('Multicall3 aggregate3', () => {
  it('decodes results, with a failed call as null', () => {
    const calls = [{ target: token, data: '70a08231' + hexWord(token) }];
    expect(encodeAggregate3(calls).startsWith('0x82ad56cb')).toBe(true);
    // (bool, bytes)[] with one success returning 32 bytes and one failure.
    const ok = hexWord(1) + hexWord(64) + hexWord(32) + hexWord(7);
    const failed = hexWord(0) + hexWord(64) + hexWord(0);
    const body = hexWord(32) + hexWord(2) + hexWord(64) + hexWord(64 + ok.length / 2) + ok + failed;
    expect(decodeAggregate3('0x' + body)).toEqual(['0x' + hexWord(7), null]);
  });
});
