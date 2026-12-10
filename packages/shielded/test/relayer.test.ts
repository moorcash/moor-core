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
  bandCeiling,
  endpoint,
  orderRelayers,
  rankRelayers,
  relayBody,
  secureRandomIndex,
} from '../src/index';
import type {
  FeeIncrease,
  PoolReader,
  RankedRelayer,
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
    // Unless a test says otherwise: cheapest first within the band, and every fee increase confirmed.
    randomIndex: () => 0,
    confirmFeeIncrease: () => Promise.resolve(true),
    ...options,
  });
}

/** A RandomIndex that returns the given picks in turn. */
function scripted(picks: number[]) {
  return () => {
    const pick = picks.shift();
    if (pick === undefined) throw new Error('no pick left');
    return pick;
  };
}

/** A relayer whose POST always fails with a 503, so the client fails over without the notes being exposed. */
const down: Handler = (_req, _body, res) =>
  json(res, 503, { error: { code: 'unavailable', message: 'down' } });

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

describe('orderRelayers', () => {
  const ranked = (...fees: bigint[]): RankedRelayer[] =>
    fees.map((fee, i) => ({
      relayer: {
        address: getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`),
        url: 'https://relay.example',
        feeByChain: {},
      },
      fee,
    }));
  const fees = (order: RankedRelayer[]) => order.map((r) => r.fee);

  it('puts the 1.2x bound inside the band: floor(cheapest * 12 / 10), inclusive', () => {
    expect(bandCeiling(100n)).toBe(120n);
    expect(bandCeiling(7n)).toBe(8n);
    expect(bandCeiling(0n)).toBe(0n);
    expect(fees(orderRelayers(ranked(121n, 120n, 100n), () => 0))).toEqual([100n, 120n, 121n]);
    // 9 is above 1.2 * 7 = 8.4, so it stays out of the band even though 9 < 7 * 1.3.
    const draw = orderRelayers(ranked(9n, 7n, 8n), () => 1);
    expect(fees(draw)).toEqual([8n, 7n, 9n]);
    expect(fees(orderRelayers(ranked(1n, 0n, 0n), () => 1))).toEqual([0n, 0n, 1n]);
  });

  it('shuffles the band, then tries the rest from the lowest fee up', () => {
    const input = ranked(130n, 120n, 110n, 125n, 100n, 121n);
    // Sorted band [100, 110, 120]: pick 2 of 3 swaps 100 and 120, then pick 1 of 2 swaps 110 and 100.
    expect(fees(orderRelayers(input, scripted([2, 1])))).toEqual([
      120n,
      100n,
      110n,
      121n,
      125n,
      130n,
    ]);
    expect(fees(orderRelayers(input, scripted([0, 1])))).toEqual([
      100n,
      120n,
      110n,
      121n,
      125n,
      130n,
    ]);
    const tied = ranked(150n, 100n, 150n);
    expect(orderRelayers(tied, () => 0).map((r) => r.relayer)).toEqual([
      tied[1]!.relayer,
      tied[0]!.relayer,
      tied[2]!.relayer,
    ]);
  });

  it('picks every band member first over many draws, and never one outside the band', () => {
    const input = ranked(200n, 120n, 100n, 121n, 119n, 110n);
    const firsts = new Map<bigint, number>();
    for (let i = 0; i < 4_000; i++) {
      const order = orderRelayers(input);
      expect(fees(order.slice(0, 4)).sort()).toEqual([100n, 110n, 119n, 120n].sort());
      expect(fees(order.slice(4))).toEqual([121n, 200n]);
      firsts.set(order[0]!.fee, (firsts.get(order[0]!.fee) ?? 0) + 1);
    }
    expect([...firsts.keys()].sort()).toEqual([100n, 110n, 119n, 120n].sort());
    // Uniform means about 1000 each; 700 is far outside chance for a fair draw.
    for (const count of firsts.values()) expect(count).toBeGreaterThan(700);
  });

  it('refuses a random index out of range', () => {
    expect(() => orderRelayers(ranked(100n, 110n), () => 2)).toThrow(RangeError);
    expect(() => orderRelayers(ranked(100n, 110n), () => 0.5)).toThrow(RangeError);
  });
});

describe('secureRandomIndex', () => {
  it('draws whole numbers below the size', () => {
    expect(secureRandomIndex(1)).toBe(0);
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++) {
      const n = secureRandomIndex(5);
      expect(Number.isInteger(n) && n >= 0 && n < 5).toBe(true);
      seen.add(n);
    }
    expect(seen.size).toBe(5);
    expect(() => secureRandomIndex(0)).toThrow(RangeError);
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
  it('sends to the only relayer in the band and polls until confirmed', async () => {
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

  it('draws the first relayer at random within the band', async () => {
    const cheap = await relayer(100n, accepting());
    const inBand = await relayer(120n, accepting());
    const req = request();
    // Sorted band is [100, 120]; pick 1 puts 120 first.
    const result = await client([cheap, inBand], [], 2_000, {
      randomIndex: scripted([1]),
    }).submit(req);
    expect(result.relayer).toBe(inBand.listing);
    expect(req.prepares).toEqual([120n]);
    expect(cheap.posts).toHaveLength(0);
  });

  it('follows a draw the app made earlier, so the fee it showed is the fee proved', async () => {
    const cheap = await relayer(100n, accepting());
    const inBand = await relayer(110n, accepting());
    const relay = client([cheap, inBand], [], 2_000, { randomIndex: scripted([1]) });
    const order = relay.candidates();
    expect(order.map((r) => r.fee)).toEqual([110n, 100n]);
    const req = request();
    const result = await relay.submit(req, order);
    expect(result.relayer).toBe(inBand.listing);
    expect(req.prepares).toEqual([110n]);
  });

  it('asks before a higher fee only, and fails over silently to an equal or lower one', async () => {
    const a = await relayer(120n, down);
    const b = await relayer(110n, down);
    const c = await relayer(100n, down);
    const d = await relayer(150n, accepting());
    const asked: FeeIncrease[] = [];
    const req = request();
    // Band [100, 110, 120] drawn as [120, 110, 100]; 150 is outside it.
    const result = await client([a, b, c, d], [], 2_000, {
      randomIndex: scripted([2, 0]),
      confirmFeeIncrease: (increase) => {
        asked.push(increase);
        return Promise.resolve(true);
      },
    }).submit(req);
    expect(result.relayer).toBe(d.listing);
    expect(asked).toEqual([{ previousFee: 120n, newFee: 150n, relayer: d.listing }]);
    expect(req.prepares).toEqual([120n, 110n, 100n, 150n]);
  });

  it('measures each increase against the last fee the user confirmed', async () => {
    const a = await relayer(100n, down);
    const b = await relayer(120n, down);
    const c = await relayer(110n, down);
    const d = await relayer(130n, accepting());
    const asked: [bigint, bigint][] = [];
    // Band drawn as [100, 120, 110], then 130.
    const result = await client([a, b, c, d], [], 2_000, {
      randomIndex: scripted([0, 1]),
      confirmFeeIncrease: ({ previousFee, newFee }) => {
        asked.push([previousFee, newFee]);
        return Promise.resolve(true);
      },
    }).submit(request());
    expect(result.relayer).toBe(d.listing);
    expect(asked).toEqual([
      [100n, 120n],
      [120n, 130n],
    ]);
  });

  it('stops with fee_increase_declined and frees the notes when the user says no', async () => {
    const cheap = await relayer(100n, down);
    const dear = await relayer(150n, accepting());
    const req = request();
    const asked: FeeIncrease[] = [];
    await expect(
      client([cheap, dear], [], 2_000, {
        confirmFeeIncrease: (increase) => {
          asked.push(increase);
          return Promise.resolve(false);
        },
      }).submit(req),
    ).rejects.toMatchObject({ code: 'fee_increase_declined' });
    expect(asked).toHaveLength(1);
    expect(dear.posts).toHaveLength(0);
    expect(req.prepares).toEqual([100n]);
    expect(req.released).toEqual([100n]);
  });

  it('treats a missing or failing confirmation as a no', async () => {
    const cheap = await relayer(100n, down);
    const dear = await relayer(150n, accepting());
    const withoutCallback = new RelayClient({
      relayers: [cheap.listing, dear.listing],
      chainId: CHAIN,
      pool,
      allowHttp: true,
    });
    await expect(withoutCallback.submit(request())).rejects.toMatchObject({
      code: 'fee_increase_declined',
    });
    await expect(
      client([cheap, dear], [], 2_000, {
        confirmFeeIncrease: () => Promise.reject(new Error('closed')),
      }).submit(request()),
    ).rejects.toMatchObject({ code: 'fee_increase_declined' });
    expect(dear.posts).toHaveLength(0);
  });

  it('keeps the notes reserved on a no while a silent relayer may still submit them', async () => {
    const silent = await relayer(5n, () => undefined);
    const dear = await relayer(12n, accepting());
    const req = request();
    await expect(
      client([silent, dear], [], 200, {
        confirmFeeIncrease: () => Promise.resolve(false),
      }).submit(req),
    ).rejects.toMatchObject({ code: 'fee_increase_declined' });
    expect(dear.posts).toHaveLength(0);
    expect(req.released).toEqual([]);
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
