import { describe, expect, it } from 'vitest';

import { isBypassing, markBypassing, wentThroughRouter } from '../src/lib/bypass';

describe('relayers that send around the relay router', () => {
  const router = '0x00000000000000000000000000000000000000bB';

  it('counts a relay through the router, or any relay where there is no router', () => {
    expect(wentThroughRouter('0x00000000000000000000000000000000000000bb', router)).toBe(true);
    expect(wentThroughRouter('0x00000000000000000000000000000000000000aa', router)).toBe(false);
    expect(wentThroughRouter(null, router)).toBe(false);
    expect(wentThroughRouter('0x00000000000000000000000000000000000000aa', null)).toBe(true);
  });

  it('remembers a bypassing relayer whatever the case of its address', () => {
    const relayer = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
    expect(isBypassing(relayer)).toBe(false);
    markBypassing(relayer);
    expect(isBypassing(relayer.toLowerCase())).toBe(true);
  });
});
