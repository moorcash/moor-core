import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { encodeFunctionData, getAddress, zeroAddress } from 'viem';
import type { Hex } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';

import { poolAbi } from '@moor/contracts';

import {
  NATIVE_FEE_KEY,
  RelayClient,
  RelayError,
  endpoint,
  rankRelayers,
  relayBody,
} from '../src/index';
import type {
  PoolReader,
  PreparedTransaction,
  RelayClientOptions,
  RelayProgress,
  RelayerListing,
} from '../src/index';

const CHAIN = 31337;
const POOL = getAddress('0x00000000000000000000000000000000000000aa');
const USDC = '0x00000000000000000000000000000000000000cc';
const HASH = `0x${'ab'.repeat(32)}`;

/** A send's calldata with the given relayer fee; the proof is filler, these tests never reach a chain. */
function prepared(
  relayerFee: bigint,
  nullifiers: readonly [bigint, bigint, bigint] = [1n, 2n, 3n],
): PreparedTransaction {
  const extData = {
    recipient: zeroAddress,
    relayer: zeroAddress,
    extAmount: 0n,
    relayerFee,
    refund: 0n,
    moorFee: 0n,
    feeLaneMoorFee: relayerFee / 1000n,
    deadline: 2_000_000_000n,
    token: zeroAddress,
    ciphertextHashes: [`0x${'01'.repeat(32)}`, `0x${'02'.repeat(32)}`, `0x${'03'.repeat(32)}`] as [
      Hex,
      Hex,
      Hex,
    ],
  };
  const data = encodeFunctionData({
    abi: poolAbi,
    functionName: 'transact',
    args: [
      {
        proof: `0x${'11'.repeat(512)}`,
        root: 7n,
        nullifiers,
        commitments: [4n, 5n, 6n],
      },
      extData,
      ['0xaa', '0xbb', '0xcc'],
    ],
  });
  return {
    kind: 'send',
    to: POOL,
    data,
    value: 0n,
    extData: {
      ...extData,
      recipient: 0n,
      relayer: 0n,
      token: 0n,
      ciphertextHashes: [1n, 2n, 3n],
    },
    nullifiers,
    commitments: [4n, 5n, 6n],
    spends: [],
    fees: { moorFee: 0n, feeLaneMoorFee: relayerFee / 1000n, relayerFee, refund: 0n },
  };
}

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

interface MockRelayer {
  listing: RelayerListing;
  posts: unknown[];
  statusCalls: number;
}

const servers: Server[] = [];
/** Requests in flight across every mock relayer, to check the client never talks to two at once. */
let inFlight = 0;
let maxInFlight = 0;
/** Nullifiers the pool marks spent: set when a mock relayer actually lands a transaction. */
const spent = new Set<bigint>();
const pool: PoolReader = {
  isSpent: (nullifiers) => Promise.resolve(nullifiers.every((n) => spent.has(n))),
};

function land(body: string): void {
  const { transaction } = JSON.parse(body) as { transaction: { nullifiers: string[] } };
  for (const n of transaction.nullifiers) spent.add(BigInt(n));
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
  inFlight = 0;
  maxInFlight = 0;
  spent.clear();
});

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A relayer that accepts every POST, lands it, and reports the given status sequence, then `confirmed`. */
function accepting(statuses: string[] = ['submitted']): Handler {
  let polled = 0;
  return (req, body, res) => {
    if (req.method === 'POST') {
      land(body);
      return json(res, 200, { id: 'job-1', txHash: HASH });
    }
    const status = statuses[polled++] ?? 'confirmed';
    json(res, 200, { id: 'job-1', status, txHash: HASH });
  };
}

async function relayer(fee: bigint | undefined, handler: Handler): Promise<MockRelayer> {
  const mock: MockRelayer = {
    listing: { address: zeroAddress, url: '', feeByChain: {} },
    posts: [],
    statusCalls: 0,
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      res.on('close', () => inFlight--);
      if (req.method === 'POST') mock.posts.push(JSON.parse(body));
      else mock.statusCalls++;
      handler(req, body, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('no port');
  const index = servers.length;
  mock.listing = {
    address: getAddress(`0x${index.toString(16).padStart(40, '0')}`),
    url: `http://127.0.0.1:${address.port}/base/`,
    feeByChain: fee === undefined ? {} : { [String(CHAIN)]: { [NATIVE_FEE_KEY]: fee } },
  };
  return mock;
}

function client(
  relayers: MockRelayer[],
  events: RelayProgress[] = [],
  ackTimeoutMs = 2_000,
  options: Partial<RelayClientOptions> = {},
) {
  return new RelayClient({
    relayers: relayers.map((r) => r.listing),
    chainId: CHAIN,
    pool,
    allowHttp: true,
    ackTimeoutMs,
    pollIntervalMs: 10,
    confirmTimeoutMs: 2_000,
    onProgress: (e) => events.push(e),
    ...options,
  });
}

/** `versions` gives each successive prepare() its nullifiers; the last one repeats. */
function request(versions: (readonly [bigint, bigint, bigint])[] = [[1n, 2n, 3n]]) {
  const prepares: bigint[] = [];
  const released: bigint[] = [];
  return {
    prepares,
    released,
    prepare: (terms: { relayerFee: bigint }) => {
      prepares.push(terms.relayerFee);
      const nullifiers = versions[Math.min(prepares.length, versions.length) - 1]!;
      return Promise.resolve(prepared(terms.relayerFee, nullifiers));
    },
    release: (tx: PreparedTransaction) => released.push(tx.fees.relayerFee),
  };
}

describe('rankRelayers', () => {
  const listing = (
    address: string,
    fees: Record<string, Record<string, bigint>>,
  ): RelayerListing => ({
    address: getAddress(address),
    url: 'https://relay.example',
    feeByChain: fees,
  });

  it('keeps relayers that quote the native coin on the chain, cheapest first', () => {
    const a = listing('0x0000000000000000000000000000000000000001', {
      '31337': { [NATIVE_FEE_KEY]: 30n },
    });
    const b = listing('0x0000000000000000000000000000000000000002', { '31337': { [USDC]: 1n } });
    const c = listing('0x0000000000000000000000000000000000000003', {
      '31337': { [NATIVE_FEE_KEY]: 10n },
    });
    const d = listing('0x0000000000000000000000000000000000000004', {
      '8453': { [NATIVE_FEE_KEY]: 1n },
    });
    const e = listing('0x0000000000000000000000000000000000000005', {
      '31337': { [NATIVE_FEE_KEY]: 10n },
    });
    expect(rankRelayers([a, b, c, d, e], CHAIN).map((r) => [r.relayer, r.fee])).toEqual([
      [c, 10n],
      [e, 10n],
      [a, 30n],
    ]);
    expect(rankRelayers([a, c], CHAIN, 20n).map((r) => r.relayer)).toEqual([c]);
  });
});

describe('endpoint', () => {
  it('appends the API path to the registered URL and refuses credentials', () => {
    expect(endpoint('https://r.example/moor/?x=1#y', '/v1/relay')).toBe(
      'https://r.example/moor/v1/relay',
    );
    expect(endpoint('https://r.example', '/v1/status/a')).toBe('https://r.example/v1/status/a');
    expect(() => endpoint('https://u:p@r.example', '/fees')).toThrow(RelayError);
    expect(() => endpoint('ftp://r.example', '/fees')).toThrow(RelayError);
  });

  it('takes plain http only to localhost, and only when allowed', () => {
    expect(() => endpoint('http://127.0.0.1:8080', '/fees')).toThrow(RelayError);
    expect(endpoint('http://127.0.0.1:8080', '/fees', true)).toBe('http://127.0.0.1:8080/fees');
    expect(endpoint('http://localhost:8080', '/fees', true)).toBe('http://localhost:8080/fees');
    expect(() => endpoint('http://r.example', '/fees', true)).toThrow(RelayError);
    expect(() => endpoint('http://10.0.0.1', '/fees', true)).toThrow(RelayError);
  });
});

describe('relayBody', () => {
  it('carries the Pool.transact arguments with numbers as decimal strings', () => {
    const body = relayBody(CHAIN, prepared(5n));
    expect(body).toMatchObject({
      chainId: CHAIN,
      pool: POOL,
      transaction: { root: '7', nullifiers: ['1', '2', '3'], commitments: ['4', '5', '6'] },
      extData: { relayer: zeroAddress, extAmount: '0', relayerFee: '5', deadline: '2000000000' },
      ciphertexts: ['0xaa', '0xbb', '0xcc'],
    });
    expect(body.transaction.proof).toHaveLength(2 + 1024);
    expect(JSON.parse(JSON.stringify(body))).toEqual(body);
  });
});

describe('RelayClient', () => {
  it('sends to the cheapest relayer only and polls until confirmed', async () => {
    const cheap = await relayer(10n, accepting(['pending', 'submitted']));
    const dear = await relayer(20n, accepting());
    const events: RelayProgress[] = [];
    const req = request();
    const result = await client([dear, cheap], events).submit(req);

    expect(result.relayer).toBe(cheap.listing);
    expect(result.txHash).toBe(HASH);
    expect(req.prepares).toEqual([10n]);
    expect(cheap.posts).toHaveLength(1);
    expect(cheap.statusCalls).toBe(3);
    expect(dear.posts).toHaveLength(0);
    expect(events.map((e) => e.type)).toEqual(['preparing', 'sending', 'submitted', 'confirmed']);
    expect(cheap.posts[0]).toEqual(JSON.parse(JSON.stringify(relayBody(CHAIN, prepared(10n)))));
  });

  it('resends the same proof to the next relayer when its fee is the same', async () => {
    const broken = await relayer(10n, (_req, _body, res) =>
      json(res, 500, { error: { code: 'internal', message: 'boom' } }),
    );
    const good = await relayer(10n, accepting());
    const events: RelayProgress[] = [];
    const req = request();
    const result = await client([broken, good], events).submit(req);

    expect(result.relayer).toBe(good.listing);
    expect(req.prepares).toEqual([10n]);
    expect(req.released).toEqual([]);
    expect(good.posts[0]).toEqual(broken.posts[0]);
    expect(events.filter((e) => e.type === 'failover')).toHaveLength(1);
    expect(maxInFlight).toBe(1);
  });

  it('proves again for the next relayer after a timeout when its fee differs', async () => {
    const silent = await relayer(5n, () => undefined);
    const good = await relayer(12n, accepting());
    const req = request();
    const result = await client([good, silent], [], 200).submit(req);

    expect(result.relayer).toBe(good.listing);
    expect(result.tx.fees.relayerFee).toBe(12n);
    expect(req.prepares).toEqual([5n, 12n]);
    expect(req.released).toEqual([5n]);
    expect(silent.posts).toHaveLength(1);
    expect(maxInFlight).toBe(1);
  });

  it('moves on when the relayed transaction fails on chain', async () => {
    const reverting = await relayer(10n, (req, _body, res) =>
      req.method === 'POST'
        ? json(res, 200, { id: 'x', txHash: HASH })
        : json(res, 200, { id: 'x', status: 'failed', code: 'reverted', reason: 'UnknownRoot' }),
    );
    const good = await relayer(11n, accepting());
    const result = await client([reverting, good]).submit(request());
    expect(result.relayer).toBe(good.listing);
  });

  it('never lets a relayer end the attempt with an error code', async () => {
    const refusing = await relayer(10n, (_req, _body, res) =>
      json(res, 400, { error: { code: 'bad_request', message: 'no' } }),
    );
    const reverting = await relayer(10n, (_req, _body, res) =>
      json(res, 422, {
        error: { code: 'simulation_failed', message: 'reverts', reason: 'InvalidProof' },
      }),
    );
    const honest = await relayer(11n, accepting());
    const result = await client([refusing, reverting, honest]).submit(request());
    expect(result.relayer).toBe(honest.listing);
    expect(honest.posts).toHaveLength(1);
  });

  it("stops before any relayer sees a transaction the client's own simulation refuses, and frees its notes", async () => {
    const good = await relayer(10n, accepting());
    const req = request();
    const simulate = () =>
      Promise.reject(new RelayError('simulation_failed', 'reverts', 'InvalidProof'));
    await expect(
      client([good], [], 2_000, { pool: { ...pool, simulate } }).submit(req),
    ).rejects.toMatchObject({ code: 'simulation_failed', reason: 'InvalidProof' });
    expect(good.posts).toHaveLength(0);
    expect(req.released).toEqual([10n]);
  });

  it('does not take a relayer at its word: a claimed confirmation that the pool does not show fails over', async () => {
    const liar = await relayer(10n, (req, _body, res) =>
      req.method === 'POST'
        ? json(res, 200, { id: 'lie', txHash: `0x${'de'.repeat(32)}` })
        : json(res, 200, { id: 'lie', status: 'confirmed', txHash: `0x${'de'.repeat(32)}` }),
    );
    const honest = await relayer(10n, accepting());
    const events: RelayProgress[] = [];
    const result = await client([liar, honest], events, 2_000, {
      confirmTimeoutMs: 150,
    }).submit(request());
    expect(result.relayer).toBe(honest.listing);
    expect(events.find((e) => e.type === 'failover')).toMatchObject({
      relayer: liar.listing,
      error: { code: 'unknown', reason: 'unverified' },
    });
    expect(events.filter((e) => e.type === 'confirmed')).toHaveLength(1);
  });

  it('refuses to prove again with other notes while an earlier version may still land', async () => {
    const silent = await relayer(5n, () => undefined);
    const good = await relayer(12n, accepting());
    const req = request([
      [1n, 2n, 3n],
      [7n, 8n, 9n],
    ]);
    await expect(client([silent, good], [], 200).submit(req)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(good.posts).toHaveLength(0);
    expect(req.prepares).toEqual([5n, 12n]);
    expect(req.released).toEqual([5n, 12n]);
  });

  it('reports an unknown outcome when a relayer that never answered landed the transaction', async () => {
    const silentLander = await relayer(5n, (_req, body) => land(body));
    const late = await relayer(12n, (_req, _body, res) =>
      json(res, 422, {
        error: { code: 'simulation_failed', message: 'spent', reason: 'NullifierAlreadySpent' },
      }),
    );
    const req = request();
    await expect(client([silentLander, late], [], 200).submit(req)).rejects.toMatchObject({
      code: 'unknown_outcome',
    });
    // The pool already shows the notes spent, so no other relayer is asked and the notes stay reserved.
    expect(late.posts).toHaveLength(0);
    expect(req.released).toEqual([]);
  });

  it('reports the earlier relayer when a later one finds the notes already spent', async () => {
    let statusCalls = 0;
    // Accepts, reports the transaction dropped (so the client moves on) while it lands after all.
    const slow = await relayer(10n, (req, body, res) => {
      if (req.method === 'POST') return json(res, 200, { id: 'slow', txHash: HASH });
      statusCalls++;
      if (statusCalls === 1) {
        land(body === '' ? JSON.stringify(slow.posts[0]) : body);
        return json(res, 200, { id: 'slow', status: 'failed', code: 'dropped' });
      }
      json(res, 200, { id: 'slow', status: 'confirmed', txHash: HASH });
    });
    const late = await relayer(10n, (_req, _body, res) =>
      json(res, 422, {
        error: { code: 'simulation_failed', message: 'spent', reason: 'NullifierAlreadySpent' },
      }),
    );
    const result = await client([slow, late]).submit(request());
    expect(result.relayer).toBe(slow.listing);
    expect(result.id).toBe('slow');
  });

  it('fails when every relayer fails, after trying each once', async () => {
    const a = await relayer(10n, (_req, _body, res) =>
      json(res, 503, { error: { code: 'unavailable', message: 'down' } }),
    );
    const b = await relayer(10n, (_req, _body, res) =>
      json(res, 429, { error: { code: 'rate_limited', message: 'slow down' } }),
    );
    const req = request();
    await expect(client([a, b]).submit(req)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(a.posts).toHaveLength(1);
    expect(b.posts).toHaveLength(1);
    expect(req.released).toEqual([10n]);
  });

  it('refuses when no relayer quotes the native coin for the chain', async () => {
    const tokenOnly = await relayer(undefined, accepting());
    await expect(client([tokenOnly]).submit(request())).rejects.toMatchObject({
      code: 'unsupported_chain',
    });
  });

  it('refuses a deposit, which only the user can submit', async () => {
    const good = await relayer(10n, accepting());
    const deposit = { ...prepared(10n), kind: 'deposit' as const };
    await expect(
      client([good]).submit({ prepare: () => Promise.resolve(deposit) }),
    ).rejects.toThrow(/deposit/);
    expect(good.posts).toHaveLength(0);
  });
});
