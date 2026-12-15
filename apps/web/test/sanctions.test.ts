import { afterEach, describe, expect, it, vi } from 'vitest';

import { hasSanctionsOracle, isSanctioned, sanctionsBlock } from '../src/lib/sanctions';

const LISTED = '0x1111111111111111111111111111111111111111';
const CLEAR = '0x2222222222222222222222222222222222222222';
const word = (v: number) => `0x${v.toString(16).padStart(64, '0')}`;

/** Answers eth_call for the oracle: 1 for LISTED, 0 for anyone else. Records each request body. */
function stubOracle(calls: { to: string; data: string }[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) => {
      const [call] = (JSON.parse(init.body as string) as { params: [{ to: string; data: string }] })
        .params;
      calls.push(call);
      const listed = call.data.toLowerCase().endsWith(LISTED.slice(2));
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: word(listed ? 1 : 0) })),
      );
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sanctions check (ADR-0036)', () => {
  it('has an oracle on every chain but Robinhood Chain and the local test chain', () => {
    for (const chain of ['ethereum', 'arbitrum', 'optimism', 'bnb', 'base'] as const) {
      expect(hasSanctionsOracle(chain)).toBe(true);
    }
    expect(hasSanctionsOracle('robinhood')).toBe(false);
    expect(hasSanctionsOracle('local')).toBe(false);
  });

  it("calls isSanctioned on the chain's oracle and reads its answer", async () => {
    const calls = stubOracle();
    expect(await isSanctioned('ethereum', LISTED)).toBe(true);
    expect(await isSanctioned('ethereum', CLEAR)).toBe(false);
    expect(calls[0]).toEqual({
      to: '0x40C57923924B5c5c5455c48D93317139ADDaC8fb',
      data: `0xdf592f7d${LISTED.slice(2).padStart(64, '0')}`,
    });
    expect(await isSanctioned('base', LISTED)).toBe(true);
    expect(calls.at(-1)!.to).toBe('0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B');
  });

  it('checks nothing where there is no oracle', async () => {
    const calls = stubOracle();
    expect(await isSanctioned('robinhood', LISTED)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('rejects when the RPC fails, and asks again next time', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('', { status: 502 }))),
    );
    const address = '0x3333333333333333333333333333333333333333';
    await expect(isSanctioned('arbitrum', address)).rejects.toThrow();
    stubOracle();
    expect(await isSanctioned('arbitrum', address)).toBe(false);
  });

  it('stops an action on a listed, unchecked or failed answer and only then', () => {
    expect(sanctionsBlock('listed', 'wallet')).toBe('This wallet is on a sanctions list');
    expect(sanctionsBlock('listed', 'destination')).toBe('This address is on a sanctions list');
    expect(sanctionsBlock('checking', 'wallet')).toMatch(/Checking/);
    expect(sanctionsBlock('failed', 'destination')).toMatch(/Couldn't check/);
    expect(sanctionsBlock('clear', 'wallet')).toBeNull();
    expect(sanctionsBlock('none', 'destination')).toBeNull();
  });
});
