import { afterEach, describe, expect, it, vi } from 'vitest';
import { NETWORKS, rpcFor } from '../src/lib/onchain';

function stubChainId(byUrl: Record<string, number>) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${byUrl[url]!.toString(16)}` }),
        ),
      ),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('custom RPC', () => {
  it('serves only the chain it reports', async () => {
    stubChainId({ 'https://base.example': 8453 });
    expect(await rpcFor('base', 'https://base.example')).toBe('https://base.example');
    expect(await rpcFor('arbitrum', 'https://base.example')).toBe(NETWORKS.arbitrum.rpc);
  });

  it('uses the public RPC when none is set', async () => {
    expect(await rpcFor('bnb')).toBe(NETWORKS.bnb.rpc);
  });
});
