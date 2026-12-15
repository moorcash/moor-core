import { describe, expect, it } from 'vitest';
import type { PublicClient } from 'viem';

import { isListed, tokenInfo, tokensFor } from '../src/lib/market';
import { ponsCalls } from '../src/private/launchpads';
import { bestRoute, hopLabel } from '../src/private/route';
import {
  addCustomToken,
  cleanSymbol,
  customToken,
  customTokens,
  removeCustomToken,
  tokenLabel,
} from '../src/lib/tokens';

const AAPL = '0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9';
const WETH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73';
const PONS = '0x39dBED3a2bd333467115dE45665cC57F813C4571';

describe('tokens added by address', () => {
  it('labels them so no contract can pass for a listed token', () => {
    expect(tokenLabel('AAPL', AAPL)).toBe('AAPL·aF3D');
    expect(tokenLabel('USDG', AAPL)).toBe('USDG·aF3D');
    expect(isListed(tokenLabel('USDG', AAPL))).toBe(false);
    expect(cleanSymbol('U S D C​')).toBe('USDC');
    expect(cleanSymbol('🚀🚀')).toBe('TOKEN');
    expect(cleanSymbol('AVERYLONGSYMBOLNAME')).toBe('AVERYLONGS');
  });

  it('keeps one entry per address and looks it up by label', () => {
    const token = {
      label: 'AAPL·aF3D',
      symbol: 'AAPL',
      name: 'Apple',
      address: AAPL,
      decimals: 18,
    } as const;
    expect(addCustomToken('local', token)).toEqual(token);
    expect(addCustomToken('local', { ...token, label: 'OTHER·aF3D' }).label).toBe('AAPL·aF3D');
    expect(customTokens('local')).toHaveLength(1);
    expect(customToken('AAPL·aF3D')?.address).toBe(AAPL);
    expect(tokenInfo('AAPL·aF3D')).toMatchObject({
      symbol: 'AAPL·aF3D',
      name: 'Apple',
      decimals: 6,
    });
    expect(tokenInfo('AAPL·aF3D').custom?.decimals).toBe(18);
    removeCustomToken('local', AAPL);
    expect(customTokens('local')).toHaveLength(0);
  });

  it('lists added tokens only on a chain with a live pool', () => {
    addCustomToken('base', { label: 'X·aF3D', symbol: 'X', name: 'X', address: AAPL, decimals: 6 });
    expect(tokensFor('base').some((t) => t.symbol === 'X·aF3D')).toBe(false);
    removeCustomToken('base', AAPL);
  });
});

describe('swap routes', () => {
  it('names each hop the way the review shows it', () => {
    expect(hopLabel({ version: 2 })).toBe('v2');
    expect(hopLabel({ version: 3, fee: 500 })).toBe('v3 0.05%');
    expect(hopLabel({ version: 3, fee: 3000 })).toBe('v3 0.3%');
    expect(hopLabel({ version: 4, fee: 10_000, tickSpacing: 200 })).toBe('v4 1%');
    expect(hopLabel({ version: 3, fee: 100 })).toBe('v3 0.01%');
  });

  type Pool = { from: string; to: string; kind: string };
  /** A client whose pools answer through `quote`; undefined means no pool, which the quoter reverts on. */
  const fakeClient = (quote: (p: Pool) => bigint | undefined) => {
    const NATIVE = '0x0000000000000000000000000000000000000000';
    const pool = (functionName: string, address: string, args: readonly unknown[]): Pool => {
      if (functionName === 'getAmountsOut') {
        const [from, to] = args[1] as [string, string];
        return { from, to, kind: 'v2' };
      }
      const p = args[0] as Record<string, unknown>;
      if (address === 'v3')
        return { from: p.tokenIn as string, to: p.tokenOut as string, kind: `v3:${String(p.fee)}` };
      const key = p.poolKey as { currency0: string; currency1: string; fee: number };
      const [from, to] = p.zeroForOne
        ? [key.currency0, key.currency1]
        : [key.currency1, key.currency0];
      const native = from === NATIVE || to === NATIVE;
      return {
        from: from === NATIVE ? WETH : from,
        to: to === NATIVE ? WETH : to,
        kind: `v4:${key.fee}:${native ? 'native' : 'erc20'}`,
      };
    };
    const answer = (p: Pool) => {
      const out = quote(p);
      if (out === undefined) throw new Error('no pool');
      return out;
    };
    type Call = { functionName: string; address: string; args: readonly unknown[] };
    return {
      // A quoter with no pool rejects; the executor turns answer's throw into that rejection.
      readContract: (c: Call) =>
        new Promise((resolve) => resolve([0n, answer(pool(c.functionName, c.address, c.args))])),
      simulateContract: (c: Call) =>
        new Promise((resolve) =>
          resolve({ result: [answer(pool(c.functionName, c.address, c.args))] }),
        ),
    } as unknown as PublicClient;
  };
  const venue = { weth: WETH, quoter: 'v3', v2Router: 'v2', v4Quoter: 'v4' } as never;

  it('takes the single pool that pays most, across versions', async () => {
    const outputs: Record<string, bigint> = {
      v2: 90n,
      'v3:500': 100n,
      'v3:3000': 99n,
      'v4:3000:native': 101n,
    };
    const route = await bestRoute(
      fakeClient((p) => outputs[p.kind]),
      venue,
      WETH,
      PONS,
      10n,
    );
    expect(route?.amountOut).toBe(101n);
    expect(route?.hops).toEqual([{ version: 4, fee: 3000, tickSpacing: 60, native: true }]);
    expect(route?.via).toEqual([]);
    expect(route?.label).toBe('Uniswap v4 0.3%');
  });

  it('goes through WETH when that pays more than any direct pool', async () => {
    const client = fakeClient((p) => {
      if (p.from === AAPL && p.to === PONS) return p.kind === 'v3:500' ? 5n : undefined;
      if (p.from === AAPL && p.to === WETH) return p.kind === 'v2' ? 40n : undefined;
      if (p.from === WETH && p.to === PONS) return p.kind === 'v3:10000' ? 50n : undefined;
      return undefined;
    });
    const route = await bestRoute(client, venue, AAPL, PONS, 10n);
    expect(route).toMatchObject({ amountOut: 50n, via: [WETH] });
    expect(route?.hops).toEqual([{ version: 2 }, { version: 3, fee: 10_000 }]);
    expect(route?.label).toBe('Uniswap v2, then v3 1% through WETH');
  });

  it('finds nothing when no pool answers', async () => {
    expect(
      await bestRoute(
        fakeClient(() => undefined),
        venue,
        AAPL,
        PONS,
        10n,
      ),
    ).toBeNull();
  });
});

describe('launchpad routes', () => {
  const venue = {
    weth: WETH,
    pons: {
      factory: '0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e',
      hook: '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044',
    },
    universalRouter: '0x8876789976decbfcbbbe364623c63652db8c0904',
    permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  } as const;
  const curve = '0x4ee248f645077d47d14c588f806619ad91d7f96a';
  const NONE = 2n ** 256n - 1n;

  it('buys on a Pons curve with the unwrapped amount, paying the clone', () => {
    const [unwrap, buy] = ponsCalls(venue, PONS, { curve, graduated: false, quote: WETH }, true);
    expect(unwrap).toMatchObject({
      target: WETH,
      amountOffset: 4n,
      selfOffset: NONE,
      valueIsAmount: false,
    });
    // buy(quoteIn, minOut, recipient): the amount at byte 4, the clone's address at byte 68, the amount as value.
    expect(buy).toMatchObject({
      target: curve,
      amountOffset: 4n,
      selfOffset: 68n,
      valueIsAmount: true,
    });
    expect(buy!.data.slice(0, 10)).toBe('0x59a87bc1');
  });

  it('sells on a Pons curve after approving exactly the amount', () => {
    const [approve, sell] = ponsCalls(venue, PONS, { curve, graduated: false, quote: WETH }, false);
    expect(approve).toMatchObject({ target: PONS, amountOffset: 36n });
    expect(sell).toMatchObject({
      target: curve,
      amountOffset: 4n,
      selfOffset: 68n,
      valueIsAmount: false,
    });
    expect(sell!.data.slice(0, 10)).toBe('0xd04c6983');
  });

  it('reaches a graduated token through the Universal Router, its amount found inside the nested call', () => {
    const calls = ponsCalls(venue, PONS, { curve, graduated: true, quote: WETH }, true);
    expect(calls).toHaveLength(2);
    const router = calls[1]!;
    expect(router.target).toBe(venue.universalRouter);
    expect(router.valueIsAmount).toBe(true);
    expect(router.amountOffset).not.toBe(NONE);
    const word = router.data.slice(
      2 + Number(router.amountOffset) * 2,
      2 + Number(router.amountOffset) * 2 + 64,
    );
    expect(BigInt(`0x${word}`)).toBe(BigInt(`0x${'a1'.repeat(15)}`));
    // Selling a graduated token goes through Permit2 first.
    expect(ponsCalls(venue, PONS, { curve, graduated: true, quote: WETH }, false)).toHaveLength(3);
  });
});
