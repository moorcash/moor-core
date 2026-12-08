import { describe, expect, it } from 'vitest';

import {
  InvalidTransitionError,
  TERMINAL_STATES,
  allowedNextStates,
  assertTransition,
  canTransition,
  initialState,
  isTerminal,
  lifecycleStateSchema,
  transition,
  transactionKindSchema,
} from '../src/index';

describe('transaction lifecycle', () => {
  it('walks the happy path for a send', () => {
    const quoted = transition('send', 'draft', 'quoted');
    const signing = transition('send', quoted, 'awaiting-signature');
    const proving = transition('send', signing, 'proving');
    const submitted = transition('send', proving, 'submitted');
    expect(transition('send', submitted, 'confirmed')).toBe('confirmed');
  });

  it('has exactly four terminal states with no way out', () => {
    expect([...TERMINAL_STATES].sort()).toEqual(['cancelled', 'confirmed', 'failed', 'refunded']);
    for (const kind of transactionKindSchema.options) {
      for (const terminal of TERMINAL_STATES) {
        expect(allowedNextStates(kind, terminal)).toEqual([]);
      }
    }
    expect(isTerminal('submitted')).toBe(false);
  });

  it('rejects skipped and backward steps', () => {
    expect(canTransition('send', 'draft', 'submitted')).toBe(false);
    expect(canTransition('send', 'confirmed', 'submitted')).toBe(false);
    expect(canTransition('send', 'submitted', 'cancelled')).toBe(false);
    expect(() => assertTransition('send', 'draft', 'confirmed')).toThrow(InvalidTransitionError);
  });

  it('lets a quote be refreshed before signing', () => {
    expect(canTransition('swap', 'quoted', 'quoted')).toBe(true);
    expect(canTransition('swap', 'awaiting-signature', 'quoted')).toBe(true);
  });

  it('allows a refund only for swaps', () => {
    expect(canTransition('swap', 'submitted', 'refunded')).toBe(true);
    for (const kind of ['send', 'deposit', 'withdraw', 'receive'] as const) {
      expect(canTransition(kind, 'submitted', 'refunded')).toBe(false);
    }
  });

  it('treats a receive as observed: it starts at submitted and is never drafted or proven', () => {
    expect(initialState('receive')).toBe('submitted');
    expect(initialState('send')).toBe('draft');
    expect(canTransition('receive', 'draft', 'quoted')).toBe(false);
    expect(canTransition('receive', 'proving', 'submitted')).toBe(false);
    expect(allowedNextStates('receive', 'submitted')).toEqual(['confirmed', 'failed']);
  });

  it('carries the offending transition in the error', () => {
    const error = (() => {
      try {
        assertTransition('deposit', 'submitted', 'refunded');
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(error).toMatchObject({
      code: 'INVALID_TRANSITION',
      kind: 'deposit',
      from: 'submitted',
      to: 'refunded',
    });
  });

  it('is typed: unreachable targets do not compile', () => {
    // @ts-expect-error confirmed is not reachable from draft
    expect(() => transition('send', 'draft', 'confirmed')).toThrow(InvalidTransitionError);
    expect(lifecycleStateSchema.options).toHaveLength(9);
  });
});
