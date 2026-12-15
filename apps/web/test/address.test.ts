import { describe, expect, it } from 'vitest';

import { evmAddressProblem, isEvmAddress } from '../src/lib/address';

const CHECKSUMMED = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

describe('evmAddressProblem', () => {
  it('accepts a checksummed address and an all-lowercase one', () => {
    expect(evmAddressProblem(CHECKSUMMED)).toBeNull();
    expect(evmAddressProblem(CHECKSUMMED.toLowerCase())).toBeNull();
    expect(isEvmAddress(CHECKSUMMED)).toBe(true);
  });

  it('rejects the zero address, however it is written', () => {
    expect(evmAddressProblem('0x0000000000000000000000000000000000000000')).toBe('zero');
    expect(isEvmAddress('0x0000000000000000000000000000000000000000')).toBe(false);
  });

  it('rejects mixed case that fails the checksum', () => {
    expect(evmAddressProblem('0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266')).toBe('checksum');
    expect(evmAddressProblem('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92267')).toBe('checksum');
  });

  it('rejects anything that is not 0x and 40 hex characters', () => {
    expect(evmAddressProblem('0x1234')).toBe('format');
    expect(evmAddressProblem(`${CHECKSUMMED}0`)).toBe('format');
    expect(evmAddressProblem(CHECKSUMMED.slice(2))).toBe('format');
  });
});
