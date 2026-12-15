import { describe, expect, it } from 'vitest';

import {
  fallbackNote,
  feeNote,
  walletChoice,
  withdrawFeeNote,
  type Relay,
} from '../src/swap/privacy';

const base: Relay = {
  chain: 'local',
  native: 'ETH',
  relay: 'network',
  relayerId: '0xaaa',
  fee: 0.003,
  transactions: 1,
  auto: false,
  feeFrom: 0.003,
  order: null,
  fallback: null,
};

describe('fee lines', () => {
  it('names the MOOR fee and the relayer fee separately', () => {
    expect(feeNote(base, { moorRate: 0.001 })).toBe(
      'Includes a 0.10% MOOR fee. Relayer fee: 0.003 ETH from your private ETH.',
    );
  });

  it('shows the band range before an automatic pick is drawn', () => {
    const auto = { ...base, auto: true, feeFrom: 0.003, fee: 0.0035 };
    expect(feeNote(auto)).toBe(
      'Relayer fee: 0.003–0.0035 ETH from your private ETH. The exact fee is in the review.',
    );
  });

  it('has no relayer fee when the wallet sends', () => {
    expect(feeNote({ ...base, relay: 'self', fee: 0 })).toBe('No fees.');
    expect(feeNote({ ...base, relay: 'self', fee: 0 }, { moorRate: 0.002, pool: true })).toBe(
      'Includes a 0.20% MOOR fee and the pool fee.',
    );
  });

  it('says why no relayer can send it, and where the wallet option is', () => {
    expect(fallbackNote({ ...base, relay: 'self', fee: 0, fallback: 'no-relayer' })).toBe(
      'No relayer takes ETH fees here. You can still send it from your wallet in the review.',
    );
    expect(fallbackNote({ ...base, relay: 'self', fee: 0, fallback: 'no-native' })).toBe(
      'No ETH in your private balance for the relayer fee. Add some, or choose to send it from your wallet in the review.',
    );
    expect(fallbackNote(base)).toBeNull();
  });

  it('puts the MOOR fee of a withdrawal on the amount entered', () => {
    expect(withdrawFeeNote(base, 0.001)).toBe(
      'MOOR fee: 0.10% of the amount entered. Relayer fee: 0.003 ETH from your private ETH.',
    );
    expect(withdrawFeeNote({ ...base, relay: 'self', fee: 0 }, 0.001)).toBe(
      'MOOR fee: 0.10% of the amount entered.',
    );
  });
});

describe('sending from the wallet', () => {
  const self = { ...base, relay: 'self' as const, fee: 0 };

  it('is never offered when a relayer sends it or self-relay was chosen in Settings', () => {
    expect(walletChoice(base, '0x1234…abcd')).toBeUndefined();
    expect(walletChoice(self, '0x1234…abcd')).toBeUndefined();
  });

  it('blocks with the reason and warns that the wallet gets linked', () => {
    expect(walletChoice({ ...self, fallback: 'no-relayer' }, '0x1234…abcd')).toEqual({
      reason: 'No relayer for ETH fees',
      warning:
        'No relayer takes ETH fees here. Sending it from your wallet links 0x1234…abcd to this transaction, and anyone can see that link onchain.',
    });
    expect(walletChoice({ ...self, fallback: 'no-native' }, '0x1234…abcd')?.reason).toBe(
      'No private ETH for the relayer fee',
    );
  });
});
