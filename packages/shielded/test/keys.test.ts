import { describe, expect, it } from 'vitest';
import { hexToBytes, toHex as viemHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { toHex } from '../src/bytes';
import {
  deriveShieldedKeys,
  encodeAddress,
  evmChain,
  isOwnAddress,
  keyRootFromSignature,
  keyRootTypedData,
  newPaymentAddress,
  parseKeyRootSignature,
  verifyKeyRootSignatures,
} from '../src/index';
import { TEST_SIGNER } from './vectors';

const SEPOLIA = evmChain(84532n);
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// Known answers for TEST_SIGNER on Base Sepolia. They pin the EIP-712 message, the key-root personalisation and the
// derivation chain; any change to them is a change of every user's keys and must show up here.
const VECTOR = {
  signature:
    '0x4ee1b30ffc4ce903c08f90e907fb4295b4f3c8842e88d1dd4b93e8ad8daaa6d67bff8d61511ef212bc29feca30eb07605bd2745efd42bf24c67347e9467885cf1c',
  m: '0x271ef1abca11e638ae6018331cac1b3f252b0e008a696bd5465f429ad19d0a6401a4adecd91cd9a3b4bbe570ff64dd0cbd9a1fcdad31da03e8bbc934ae5b6d8b',
  ask: 0x7a7acad1f8386c68fec5a95565a61a15950e332c065741b4a4772cc31027350n,
  nk: 0x1401eef943e35b6ac26b25bde6c63599971d9a4e28e5767edd934f988b8f3ebn,
  ok: 0x349609de92f83ccc6e70ced27e1619d694712deec32ffcc42e316506ef9cdf2n,
  ivk: 0xf8d5fff7f7e2201e4e8dbd24d2a06795e00b96856219f19cbe548d1d2131707n,
  ovk: '0xf217d2453260c9b97be488d61e98928b57eb9cbd8cfc7faf1096938737cda0a6',
  // Diversifier 07 x 11.
  pkD: '0x9493d346c22864e09d5c627b1045c21931e23e19139a17af6b9b21df055f7e6c',
  ownerD: 0x11fc7e44b34484fc5f14aae5475e34df560b5c83e4d959558f213fea87619d6cn,
  address:
    'moort1h4lj8k8823xht3v0zjfm3tptwujvjxuphctvqeansq972zsy6vvr0xj32xxxaq9trh8gcw6mw9yye02kluzhfg6vnvh4dd96mwenm5xrwk4u750vljtnpqd02l86tzn9pvf4am34',
} as const;

describe('key root', () => {
  it('signs the EIP-712 message deterministically and derives the pinned keys', async () => {
    const signature = await TEST_SIGNER.signTypedData(keyRootTypedData(84532n));
    expect(signature).toBe(VECTOR.signature);
    const m = keyRootFromSignature(signature);
    expect(toHex(m)).toBe(VECTOR.m);
    const keys = deriveShieldedKeys(m, SEPOLIA);
    expect(keys.spending.ask).toBe(VECTOR.ask);
    expect(keys.spending.nk).toBe(VECTOR.nk);
    expect(keys.nk).toBe(VECTOR.nk);
    expect(keys.ownerKey).toBe(VECTOR.ok);
    expect(keys.ivk).toBe(VECTOR.ivk);
    expect(toHex(keys.ovk)).toBe(VECTOR.ovk);

    const address = newPaymentAddress(keys, new Uint8Array(11).fill(7));
    expect(toHex(address.pkD)).toBe(VECTOR.pkD);
    expect(address.ownerD).toBe(VECTOR.ownerD);
    expect(encodeAddress(address)).toBe(VECTOR.address);
  });

  it('puts the chain id in the EIP-712 domain, so each chain gets its own signature', async () => {
    const typed = keyRootTypedData(8453);
    expect(typed.domain).toEqual({ name: 'MOOR', version: '1', chainId: 8453n });
    expect(typed.message.notice).toMatch(/not a transaction/);
    const base = await TEST_SIGNER.signTypedData(typed);
    expect(base).not.toBe(VECTOR.signature);
  });

  it('accepts only r || s of a canonical 65-byte signature', () => {
    const bytes = hexToBytes(VECTOR.signature);
    expect(parseKeyRootSignature(bytes)).toEqual(bytes.slice(0, 64));
    expect(() => parseKeyRootSignature(bytes.slice(0, 64))).toThrow(/65 bytes/);

    const s = BigInt(viemHex(bytes.slice(32, 64)));
    const twin = Uint8Array.from(bytes);
    twin.set(hexToBytes(`0x${(N - s).toString(16).padStart(64, '0')}`), 32);
    twin[64] = twin[64] === 27 ? 28 : 27;
    expect(() => parseKeyRootSignature(twin)).toThrow(/malleable/);

    const zeroR = Uint8Array.from(bytes);
    zeroR.fill(0, 0, 32);
    expect(() => parseKeyRootSignature(zeroR)).toThrow(/r out of range/);

    const badV = Uint8Array.from(bytes);
    badV[64] = 2;
    expect(() => parseKeyRootSignature(badV)).toThrow(/v must be/);
  });

  it('checks the two signatures match and come from the connected account', async () => {
    const sig = VECTOR.signature;
    await expect(
      verifyKeyRootSignatures({
        address: TEST_SIGNER.address,
        chainId: 84532n,
        signatures: [sig, sig],
      }),
    ).resolves.toBeUndefined();

    const other = privateKeyToAccount(`0x${'22'.repeat(32)}`);
    await expect(
      verifyKeyRootSignatures({ address: other.address, chainId: 84532n, signatures: [sig, sig] }),
    ).rejects.toThrow(/not from the connected account/);

    const otherSig = await other.signTypedData(keyRootTypedData(84532n));
    await expect(
      verifyKeyRootSignatures({
        address: TEST_SIGNER.address,
        chainId: 84532n,
        signatures: [sig, otherSig],
      }),
    ).rejects.toThrow(/two different signatures/);

    await expect(
      verifyKeyRootSignatures({
        address: TEST_SIGNER.address,
        chainId: 8453n,
        signatures: [sig, sig],
      }),
    ).rejects.toThrow(/not from the connected account/);
  });
});

describe('keys and addresses', () => {
  const m = keyRootFromSignature(VECTOR.signature);
  const keys = deriveShieldedKeys(m, SEPOLIA);

  it('gives unrelated keys per chain and per account', () => {
    const base = deriveShieldedKeys(m, evmChain(8453n));
    const second = deriveShieldedKeys(m, SEPOLIA, 1);
    for (const other of [base, second]) {
      expect(other.spending.ask).not.toBe(keys.spending.ask);
      expect(other.nk).not.toBe(keys.nk);
      expect(other.ivk).not.toBe(keys.ivk);
      expect(other.ownerKey).not.toBe(keys.ownerKey);
    }
  });

  it('makes a fresh address each time, every one recognised as the account own', () => {
    const a = newPaymentAddress(keys);
    const b = newPaymentAddress(keys);
    expect(a.diversifier).not.toEqual(b.diversifier);
    expect(a.pkD).not.toEqual(b.pkD);
    expect(a.ownerD).not.toBe(b.ownerD);
    expect(isOwnAddress(keys, a)).toBe(true);
    expect(isOwnAddress(keys, b)).toBe(true);
  });

  it('refuses an address that mixes fields of two addresses or belongs to another account', () => {
    const a = newPaymentAddress(keys);
    const b = newPaymentAddress(keys);
    expect(isOwnAddress(keys, { ...a, pkD: b.pkD })).toBe(false);
    expect(isOwnAddress(keys, { ...a, ownerD: b.ownerD })).toBe(false);
    const stranger = deriveShieldedKeys(m, SEPOLIA, 7);
    expect(isOwnAddress(stranger, a)).toBe(false);
    expect(isOwnAddress(keys, { ...a, chain: evmChain(8453n) })).toBe(false);
  });

  it('rejects a diversifier of the wrong size', () => {
    expect(() => newPaymentAddress(keys, new Uint8Array(10))).toThrow(/11 bytes/);
  });
});
