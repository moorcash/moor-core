import type { Transaction } from '@moor/shared';
import { describe, expect, it } from 'vitest';

import {
  MoorAbortError,
  MoorApiClient,
  MoorApiError,
  MoorContractError,
  MoorNetworkError,
  MoorSdkError,
} from '../src/index';

const USDC = 'eip155:31337/erc20:0x00000000000000000000000000000000000000aa';
const ETH = 'eip155:31337/native';
const NOW = '2026-12-08T00:00:00.000Z';

interface Recorded {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

/** Fake fetch that records each request and answers with the given status and JSON body. */
function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const requests: Recorded[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    requests.push({
      method: init?.method ?? 'GET',
      url: input instanceof Request ? input.url : input.toString(),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
  };
  return { fetch, requests };
}

function client(fetch: typeof globalThis.fetch) {
  return new MoorApiClient({ baseUrl: 'https://api.test/', fetch });
}

const transaction: Transaction = {
  id: 'tx_1',
  kind: 'send',
  state: 'draft',
  chainId: 'eip155:31337',
  assetId: USDC,
  amount: '1000000',
  toAssetId: null,
  quoteId: null,
  history: [{ state: 'draft', at: NOW }],
  createdAt: NOW,
  updatedAt: NOW,
  mock: true,
};

const quote = {
  id: 'q1',
  kind: 'send',
  chainId: 'eip155:31337',
  assetId: USDC,
  amount: '1000000',
  toAssetId: null,
  networkGas: {
    kind: 'networkGas',
    assetId: ETH,
    amount: '21000000000000',
    gasUnits: '21000',
    gasPrice: '1000000000',
    estimate: true,
    paidBy: 'user',
    sponsoredByMoor: false,
  },
  relayerServiceFee: null,
  protocolFee: {
    kind: 'protocolFee',
    assetId: USDC,
    amount: '1000',
    bps: 10,
    rounding: 'provisional-floor',
    collection: 'not-available',
    collectionBlockedBy: 'ADR-0011',
  },
  expiresAt: NOW,
  mock: true,
};

describe('MoorApiClient routes', () => {
  it('gets health from the trimmed base URL', async () => {
    const { fetch, requests } = fakeFetch(200, { status: 'ok', mock: true });
    await expect(client(fetch).health()).resolves.toEqual({ status: 'ok', mock: true });
    expect(requests[0]).toMatchObject({ method: 'GET', url: 'https://api.test/health' });
  });

  it('returns the readiness body on 503 instead of throwing', async () => {
    const body = { status: 'not_ready', checks: { storage: false } };
    const { fetch } = fakeFetch(503, body);
    await expect(client(fetch).ready()).resolves.toEqual(body);
  });

  it('lists assets with a query string', async () => {
    const { fetch, requests } = fakeFetch(200, { items: [], mock: true });
    await client(fetch).listAssets({ chainId: 'eip155:31337' });
    expect(requests[0]?.url).toBe('https://api.test/v1/assets?chainId=eip155%3A31337');
  });

  it('posts a send quote with defaults applied and parses the three charges', async () => {
    const { fetch, requests } = fakeFetch(200, { quote });
    const result = await client(fetch).quoteSend({
      chainId: 'eip155:31337',
      assetId: USDC,
      amount: '1000000',
    });
    expect(requests[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.test/v1/quotes/send',
      body: { chainId: 'eip155:31337', assetId: USDC, amount: '1000000', relayerId: null },
      headers: { 'content-type': 'application/json' },
    });
    expect(result.quote.protocolFee.collection).toBe('not-available');
    expect(result.quote.networkGas.sponsoredByMoor).toBe(false);
  });

  it('posts a swap quote', async () => {
    const other = 'eip155:31337/erc20:0x00000000000000000000000000000000000000bb';
    const swapQuote = {
      ...quote,
      kind: 'swap',
      toAssetId: other,
      protocolFee: { ...quote.protocolFee, amount: '2000', bps: 20, collectionBlockedBy: 'F-15' },
    };
    const { fetch, requests } = fakeFetch(200, { quote: swapQuote });
    const result = await client(fetch).quoteSwap({
      chainId: 'eip155:31337',
      fromAssetId: USDC,
      toAssetId: other,
      amount: '1000000',
    });
    expect(requests[0]?.url).toBe('https://api.test/v1/quotes/swap');
    expect(result.quote.toAssetId).toBe(other);
  });

  it('creates, gets, lists and transitions transactions', async () => {
    const one = fakeFetch(200, { transaction });
    await client(one.fetch).createTransaction({
      kind: 'send',
      chainId: 'eip155:31337',
      assetId: USDC,
      amount: '1000000',
    });
    expect(one.requests[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.test/v1/transactions',
      body: { kind: 'send', toAssetId: null },
    });

    await client(one.fetch).getTransaction('tx_1');
    expect(one.requests[1]?.url).toBe('https://api.test/v1/transactions/tx_1');

    await client(one.fetch).transitionTransaction('tx_1', { to: 'quoted', quoteId: 'q1' });
    expect(one.requests[2]).toMatchObject({
      method: 'POST',
      url: 'https://api.test/v1/transactions/tx_1/transitions',
      body: { to: 'quoted', quoteId: 'q1' },
    });

    const list = fakeFetch(200, { items: [transaction], nextCursor: null, mock: true });
    const page = await client(list.fetch).listTransactions({ kind: 'send', limit: 5 });
    expect(list.requests[0]?.url).toBe('https://api.test/v1/transactions?limit=5&kind=send');
    expect(page.items).toHaveLength(1);
  });

  it('lists independent relayers and activity', async () => {
    const relayers = fakeFetch(200, { items: [], moorOperatesRelayers: false, mock: true });
    await expect(client(relayers.fetch).listRelayers()).resolves.toMatchObject({
      moorOperatesRelayers: false,
    });
    const activity = fakeFetch(200, {
      items: [
        {
          id: 'a1',
          transactionId: 'tx_1',
          kind: 'send',
          state: 'draft',
          chainId: 'eip155:31337',
          assetId: USDC,
          amount: '1',
          occurredAt: NOW,
          mock: true,
        },
      ],
      nextCursor: 'next',
      mock: true,
    });
    const page = await client(activity.fetch).listActivity({ cursor: 'c1' });
    expect(activity.requests[0]?.url).toBe('https://api.test/v1/activity?limit=20&cursor=c1');
    expect(page.nextCursor).toBe('next');
  });

  it('sends the session header to session routes only', async () => {
    const empty = fakeFetch(200, { items: [], nextCursor: null, mock: true });
    const withSession = new MoorApiClient({
      baseUrl: 'https://api.test',
      fetch: empty.fetch,
      authorization: () => Promise.resolve('MockSession alice'),
    });
    await withSession.listActivity();
    expect(empty.requests[0]?.headers.authorization).toBe('MockSession alice');

    const assets = fakeFetch(200, { items: [], mock: true });
    await new MoorApiClient({
      baseUrl: 'https://api.test',
      fetch: assets.fetch,
      authorization: () => 'MockSession alice',
    }).listAssets();
    expect(assets.requests[0]?.headers.authorization).toBeUndefined();
  });
});

describe('MoorApiClient errors', () => {
  it('turns error envelopes into MoorApiError with details', async () => {
    const { fetch } = fakeFetch(400, {
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Bad',
        requestId: 'r1',
        details: [{ path: 'amount', message: 'Required' }],
      },
    });
    const error = await client(fetch)
      .health()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MoorApiError);
    expect(error).toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      requestId: 'r1',
      details: [{ path: 'amount', message: 'Required' }],
    });
  });

  it('falls back to UNKNOWN and the x-request-id header without an envelope', async () => {
    const { fetch } = fakeFetch(502, 'Bad gateway', { 'x-request-id': 'edge-1' });
    await expect(client(fetch).health()).rejects.toMatchObject({
      status: 502,
      code: 'UNKNOWN',
      requestId: 'edge-1',
    });
  });

  it('rejects responses that drift from the contract', async () => {
    const { fetch } = fakeFetch(200, { status: 'fine' });
    await expect(client(fetch).health()).rejects.toBeInstanceOf(MoorContractError);
  });

  it('validates requests before sending anything', async () => {
    const { fetch, requests } = fakeFetch(200, {});
    await expect(
      client(fetch).quoteSend({ chainId: 'eip155:31337', assetId: USDC, amount: '1.5' }),
    ).rejects.toMatchObject({ direction: 'request', route: 'quoteSend' });
    await expect(client(fetch).getTransaction('')).rejects.toBeInstanceOf(MoorContractError);
    expect(requests).toHaveLength(0);
  });

  it('never sends key material, even through an untyped body', async () => {
    const { fetch, requests } = fakeFetch(200, {});
    const sneaky = { to: 'quoted', quoteId: 'q1', viewingKey: 'abc' } as unknown as {
      to: 'quoted';
    };
    // Strict request schemas reject unknown keys; the secret scan behind them is a second line of defence.
    await expect(client(fetch).transitionTransaction('tx_1', sneaky)).rejects.toBeInstanceOf(
      MoorContractError,
    );
    expect(requests).toHaveLength(0);
  });

  it('reports a caller abort as MoorAbortError', async () => {
    const controller = new AbortController();
    const fetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    const pending = client(fetch).health({ signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(MoorAbortError);
  });

  it('reports timeouts and network failures as MoorNetworkError', async () => {
    const hang: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Timed out', 'TimeoutError'));
        });
      });
    const slow = new MoorApiClient({ baseUrl: 'https://api.test', fetch: hang, timeoutMs: 10 });
    await expect(slow.health()).rejects.toMatchObject({
      name: 'MoorNetworkError',
      timedOut: true,
    });

    const offline: typeof globalThis.fetch = () => Promise.reject(new TypeError('fetch failed'));
    const error = await client(offline)
      .health()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MoorNetworkError);
    expect(error).toMatchObject({ timedOut: false });
  });

  it('reports a timeout while reading the body as MoorNetworkError, not a contract error', async () => {
    const stallBody: typeof globalThis.fetch = (_input, init) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () => {
                controller.error(new DOMException('Timed out', 'TimeoutError'));
              });
            },
          }),
          { status: 200 },
        ),
      );
    const slow = new MoorApiClient({
      baseUrl: 'https://api.test',
      fetch: stallBody,
      timeoutMs: 10,
    });
    await expect(slow.health()).rejects.toMatchObject({
      name: 'MoorNetworkError',
      timedOut: true,
    });
  });

  it('wraps a failing session callback in MoorSdkError', async () => {
    const { fetch, requests } = fakeFetch(200, {});
    const failing = new MoorApiClient({
      baseUrl: 'https://api.test',
      fetch,
      authorization: () => Promise.reject(new Error('wallet locked')),
    });
    await expect(failing.getTransaction('tx_1')).rejects.toBeInstanceOf(MoorSdkError);
    expect(requests).toHaveLength(0);
  });
});
