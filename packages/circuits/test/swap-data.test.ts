import { describe, expect, it } from 'vitest';

import {
  encodeSwapData,
  encodeSwapPath,
  encodeV3Path,
  swapDataHash,
  swapFeeOf,
  swapFeeOnTop,
} from '../src/index';

const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString('hex')}`;
const repeated = (byte: string) => BigInt(`0x${byte.repeat(20)}`);

describe('swap data', () => {
  const path = encodeV3Path([repeated('22'), repeated('33')], [100]);
  const data = {
    tokenOut: repeated('11'),
    minOut: 299n * 10n ** 18n,
    path,
    surplusP: 5n,
    surplusCiphertextHash: 0xaan,
  };

  it('encodes a one-hop Uniswap v3 path as token, 3-byte fee, token', () => {
    expect(hex(path)).toBe(`0x${'22'.repeat(20)}000064${'33'.repeat(20)}`);
    const twoHops = encodeV3Path([1n, 2n, 3n], [500, 3000]);
    expect(twoHops.length).toBe(20 + 2 * 23);
    expect(hex(twoHops.subarray(20, 23))).toBe('0x0001f4');
    expect(hex(twoHops.subarray(43, 46))).toBe('0x000bb8');
    expect(() => encodeV3Path([1n], [])).toThrow(RangeError);
    expect(() => encodeV3Path([1n, 2n], [1 << 24])).toThrow(RangeError);
  });

  // The SwapAdapter's format (ADR-0047), the bytes the forge fork tests build with abi.encodePacked.
  it('encodes v2, v3 and hook-less v4 hops for the SwapAdapter', () => {
    const tokens = [repeated('22'), repeated('33'), repeated('44'), repeated('55')];
    const path = encodeSwapPath(tokens, [
      { version: 3, fee: 500 },
      { version: 2 },
      { version: 4, fee: 3000, tickSpacing: 60, native: true },
    ]);
    expect(hex(path)).toBe(
      `0x${'22'.repeat(20)}0001f4${'33'.repeat(20)}800000${'44'.repeat(20)}a00bb800003c${'55'.repeat(20)}`,
    );
    expect(
      hex(encodeSwapPath(tokens.slice(0, 2), [{ version: 4, fee: 10_000, tickSpacing: 200 }])),
    ).toBe(`0x${'22'.repeat(20)}9027100000c8${'33'.repeat(20)}`);
    expect(
      encodeSwapPath(tokens.slice(0, 3), [
        { version: 3, fee: 500 },
        { version: 3, fee: 3000 },
      ]),
    ).toEqual(encodeV3Path(tokens.slice(0, 3), [500, 3000]));
    expect(() => encodeSwapPath(tokens.slice(0, 2), [{ version: 3, fee: 1_000_001 }])).toThrow(
      RangeError,
    );
    expect(() =>
      encodeSwapPath(tokens.slice(0, 2), [{ version: 4, fee: 3000, tickSpacing: 0 }]),
    ).toThrow(RangeError);
    expect(() => encodeSwapPath(tokens.slice(0, 2), [])).toThrow(RangeError);
    // A calls hop: field, 3-byte length, the route bytes, then the next token.
    expect(
      hex(
        encodeSwapPath(tokens.slice(0, 2), [
          { version: 'calls', route: new Uint8Array([0xab, 0xcd]) },
        ]),
      ),
    ).toBe(`0x${'22'.repeat(20)}c00000000002abcd${'33'.repeat(20)}`);
  });

  // Known answer from `cast abi-encode "f((address,uint128,bytes,uint256,bytes32))"` (Foundry), the encoding
  // Solidity's abi.encode(SwapData) gives; the forge swap tests also compare every fixture's hash on chain.
  it('matches abi.encode(SwapData)', () => {
    expect(hex(encodeSwapData(data))).toBe(
      '0x0000000000000000000000000000000000000000000000000000000000000020' +
        '0000000000000000000000001111111111111111111111111111111111111111' +
        '000000000000000000000000000000000000000000000010357563d481cc0000' +
        '00000000000000000000000000000000000000000000000000000000000000a0' +
        '0000000000000000000000000000000000000000000000000000000000000005' +
        '00000000000000000000000000000000000000000000000000000000000000aa' +
        '000000000000000000000000000000000000000000000000000000000000002b' +
        `${'22'.repeat(20)}000064${'33'.repeat(20)}` +
        '0'.repeat(42),
    );
    expect(swapDataHash(data)).toBe(
      0x83c602dc42012a53f5dbe965008aad21f6662298b7c21154e3c45f95de81f7cen,
    );
    expect(() => encodeSwapData({ ...data, minOut: 1n << 128n })).toThrow(RangeError);
  });

  it('takes the 0.20% swap fee on the amount entered, halves up', () => {
    expect(swapFeeOf(249n)).toBe(0n);
    expect(swapFeeOf(250n)).toBe(1n);
    expect(swapFeeOf(300_000_250n)).toBe(600_001n);
    expect(swapFeeOf(300_000_249n)).toBe(600_000n);
    // At a half step two fees are consistent for one amountIn: swapFeeOnTop gives the smaller, and a wallet that
    // starts from E (as the fixtures do) may bind the other; the contract accepts either, the proof binds one.
    const amountIn = 299_400_249n;
    expect(swapFeeOnTop(amountIn)).toBe(600_000n);
    expect(swapFeeOf(amountIn + 600_000n)).toBe(600_000n);
    expect(swapFeeOf(amountIn + 600_001n)).toBe(600_001n);
    expect(swapFeeOnTop(1_000_000n)).toBe(2_004n);
    expect(swapFeeOf(1_000_000n + 2_004n)).toBe(2_004n);
  });
});
