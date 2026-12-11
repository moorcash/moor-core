import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { encodeFunctionData, getAddress, zeroAddress, zeroHash } from 'viem';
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
  secureRandomBelow,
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
    ciphertextHashes: [
      `0x${'01'.repeat(32)}`,
      `0x${'02'.repeat(32)}`,
      `0x${'03'.repeat(32)}`,
      `0x${'04'.repeat(32)}`,
      `0x${'05'.repeat(32)}`,
    ] as [Hex, Hex, Hex, Hex, Hex],
    swapDataHash: zeroHash,
  };
  const data = encodeFunctionData({
    abi: poolAbi,
    functionName: 'transact',
    args: [
      {
        proof: `0x${'11'.repeat(512)}`,
        root: 7n,
        nullifiers,
        commitments: [4n, 5n, 6n, 7n, 8n],
      },
      extData,
      ['0xaa', '0xbb', '0xcc', '0xdd', '0xee'],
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
      ciphertextHashes: [1n, 2n, 3n, 4n, 5n],
      swapDataHash: 0n,
    },
    nullifiers,
    commitments: [4n, 5n, 6n, 7n, 8n],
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

async function relayer(
  fee: bigint | undefined,
  handler: Handler,
  stake = 1n,
): Promise<MockRelayer> {
  const mock: MockRelayer = {
    listing: { address: zeroAddress, url: '', stake, feeByChain: {} },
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
    stake,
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
    // Unless a test says otherwise: cheapest first within the band (equal stakes), and every fee increase confirmed.
    randomBelow: () => 0n,
    confirmFeeIncrease: () => Promise.resolve(true),
    ...options,
  });
}

/** A RandomBelow that returns the given picks in turn and records each bound it was asked for. */
function scripted(picks: bigint[], bounds: bigint[] = []) {
  return (bound: bigint) => {
    bounds.push(bound);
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
    stake: 1n,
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
  /** Relayers with these fees; every stake is 1 unless `stakes` says otherwise. */
  const ranked = (fees: bigint[], stakes: bigint[] = []): RankedRelayer[] =>
    fees.map((fee, i) => ({
      relayer: {
        address: getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`),
        url: 'https://relay.example',
        stake: stakes[i] ?? 1n,
        feeByChain: {},
      },
      fee,
    }));
  const fees = (order: RankedRelayer[]) => order.map((r) => r.fee);
  const stakes = (order: RankedRelayer[]) => order.map((r) => r.relayer.stake);

  it('puts the 1.2x bound inside the band: floor(cheapest * 12 / 10), inclusive', () => {
    expect(bandCeiling(100n)).toBe(120n);
    expect(bandCeiling(7n)).toBe(8n);
    expect(bandCeiling(0n)).toBe(0n);
    expect(fees(orderRelayers(ranked([121n, 120n, 100n]), () => 0n))).toEqual([100n, 120n, 121n]);
    // 9 is above 1.2 * 7 = 8.4, so it stays out of the band even though 9 < 7 * 1.3.
    const draw = orderRelayers(ranked([9n, 7n, 8n]), () => 1n);
    expect(fees(draw)).toEqual([8n, 7n, 9n]);
    expect(fees(orderRelayers(ranked([1n, 0n, 0n]), () => 1n))).toEqual([0n, 0n, 1n]);
  });

  it('draws the band by stake without replacement, then tries the rest from the lowest fee up', () => {
    const input = ranked([130n, 120n, 110n, 125n, 100n, 121n]);
    // Sorted band [100, 110, 120], one stake each: 2 of 3 takes 120, then 0 of 2 takes 100.
    const bounds: bigint[] = [];
    expect(fees(orderRelayers(input, scripted([2n, 0n], bounds)))).toEqual([
      120n,
      100n,
      110n,
      121n,
      125n,
      130n,
    ]);
    expect(bounds).toEqual([3n, 2n]);
    expect(fees(orderRelayers(input, scripted([0n, 1n])))).toEqual([
      100n,
      120n,
      110n,
      121n,
      125n,
      130n,
    ]);
    const tied = ranked([150n, 100n, 150n]);
    expect(orderRelayers(tied, () => 0n).map((r) => r.relayer)).toEqual([
      tied[1]!.relayer,
      tied[0]!.relayer,
      tied[2]!.relayer,
    ]);
  });

  it('maps a draw below the total stake onto the relayer whose share holds it', () => {
    // Sorted band [100 (stake 5), 110 (stake 2), 120 (stake 3)]: points 0-4, 5-6 and 7-9.
    const input = ranked([110n, 120n, 100n], [2n, 3n, 5n]);
    const first = (point: bigint) => {
      const bounds: bigint[] = [];
      const order = orderRelayers(input, scripted([point, 0n], bounds));
      expect(bounds[0]).toBe(10n);
      return order[0]!.fee;
    };
    expect([0n, 4n, 5n, 6n, 7n, 9n].map(first)).toEqual([100n, 100n, 110n, 110n, 120n, 120n]);
    // After 110 is taken the total is 8: point 5 is past 100's share of 5, so 120 is next.
    const bounds: bigint[] = [];
    expect(fees(orderRelayers(input, scripted([5n, 5n], bounds)))).toEqual([110n, 120n, 100n]);
    expect(bounds).toEqual([10n, 8n]);
  });

  it('gives a relayer with no stake weight 0 while any relayer left in the band has stake', () => {
    // Band [100 (stake 0), 110 (stake 4), 115 (stake 0)]; outside it, 200 with a large stake.
    const input = ranked([100n, 110n, 115n, 200n], [0n, 4n, 0n, 1_000n]);
    const bounds: bigint[] = [];
    // Every point below 4 lands on 110; the two unstaked relayers are then drawn uniformly.
    const order = orderRelayers(input, scripted([3n, 1n], bounds));
    expect(fees(order)).toEqual([110n, 115n, 100n, 200n]);
    expect(bounds).toEqual([4n, 2n]);
    for (let i = 0; i < 200; i++) expect(orderRelayers(input)[0]!.fee).toBe(110n);
  });

  it('draws uniformly when no relayer in the band has stake, never one outside it', () => {
    const input = ranked([100n, 110n, 120n, 130n], [0n, 0n, 0n, 9n]);
    const bounds: bigint[] = [];
    expect(fees(orderRelayers(input, scripted([2n, 0n], bounds)))).toEqual([
      120n,
      100n,
      110n,
      130n,
    ]);
    expect(bounds).toEqual([3n, 2n]);
    const firsts = new Map<bigint, number>();
    for (let i = 0; i < 3_000; i++) {
      const fee = orderRelayers(input)[0]!.fee;
      firsts.set(fee, (firsts.get(fee) ?? 0) + 1);
    }
    expect([...firsts.keys()].sort()).toEqual([100n, 110n, 120n]);
    // About 1000 each; 800 is far outside chance for a fair draw.
    for (const count of firsts.values()) expect(count).toBeGreaterThan(800);
  });

  it('picks every staked band member first over many draws, and never one outside the band', () => {
    const input = ranked([200n, 120n, 100n, 121n, 119n, 110n]);
    const firsts = new Map<bigint, number>();
    for (let i = 0; i < 4_000; i++) {
      const order = orderRelayers(input);
      expect(fees(order.slice(0, 4)).sort()).toEqual([100n, 110n, 119n, 120n].sort());
      expect(fees(order.slice(4))).toEqual([121n, 200n]);
      firsts.set(order[0]!.fee, (firsts.get(order[0]!.fee) ?? 0) + 1);
    }
    expect([...firsts.keys()].sort()).toEqual([100n, 110n, 119n, 120n].sort());
    // Equal stakes mean about 1000 each; 700 is far outside chance for a fair draw.
    for (const count of firsts.values()) expect(count).toBeGreaterThan(700);
  });

  it('picks in proportion to stake: 1 to 3 gives about 25% and 75%', () => {
    const input = ranked([100n, 110n], [10n ** 24n, 3n * 10n ** 24n]);
    const runs = 20_000;
    let small = 0;
    for (let i = 0; i < runs; i++) {
      const order = orderRelayers(input);
      if (order[0]!.fee === 100n) small++;
      expect(stakes(order).sort()).toEqual([10n ** 24n, 3n * 10n ** 24n]);
    }
    // Expected 5000 with a standard deviation of about 61; 400 is more than 6 of them.
    expect(Math.abs(small - runs / 4)).toBeLessThan(400);
  });

  it('refuses a draw out of range and a negative stake', () => {
    expect(() => orderRelayers(ranked([100n, 110n]), () => 2n)).toThrow(RangeError);
    expect(() => orderRelayers(ranked([100n, 110n]), () => -1n)).toThrow(RangeError);
    expect(() => orderRelayers(ranked([100n, 110n]), (() => 0) as never)).toThrow(RangeError);
    expect(() => orderRelayers(ranked([100n, 110n], [1n, -1n]), () => 0n)).toThrow(RangeError);
  });
});

describe('secureRandomBelow', () => {
  it('draws whole numbers below the bound', () => {
    expect(secureRandomBelow(1n)).toBe(0n);
    const seen = new Set<bigint>();
    for (let i = 0; i < 500; i++) {
      const n = secureRandomBelow(5n);
      expect(n >= 0n && n < 5n).toBe(true);
      seen.add(n);
    }
    expect(seen.size).toBe(5);
    expect(() => secureRandomBelow(0n)).toThrow(RangeError);
  });

  it('covers bounds wider than 64 bits and byte boundaries', () => {
    const wide = 3n * 10n ** 26n;
    let high = 0;
    for (let i = 0; i < 400; i++) {
      const n = secureRandomBelow(wide);
      expect(n >= 0n && n < wide).toBe(true);
      if (n >= wide / 2n) high++;
    }
    expect(high).toBeGreaterThan(140);
    expect(high).toBeLessThan(260);
    for (const bound of [256n, 257n, 65_536n]) {
      for (let i = 0; i < 200; i++) expect(secureRandomBelow(bound) < bound).toBe(true);
    }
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
      transaction: {
        root: '7',
        nullifiers: ['1', '2', '3'],
        commitments: ['4', '5', '6', '7', '8'],
      },
      extData: { relayer: zeroAddress, extAmount: '0', relayerFee: '5', deadline: '2000000000' },
      ciphertexts: ['0xaa', '0xbb', '0xcc', '0xdd', '0xee'],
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
      randomBelow: scripted([1n]),
    }).submit(req);
    expect(result.relayer).toBe(inBand.listing);
    expect(req.prepares).toEqual([120n]);
    expect(cheap.posts).toHaveLength(0);
  });

  it('weights the first pick by stake and never picks an unstaked relayer while a staked one is in the band', async () => {
    const unstaked = await relayer(100n, accepting(), 0n);
    const small = await relayer(105n, accepting(), 1n);
    const large = await relayer(110n, accepting(), 3n);
    const bounds: bigint[] = [];
    // Total stake 4; point 1 is past the small relayer's share of 1.
    const relay = client([unstaked, small, large], [], 2_000, {
      randomBelow: scripted([1n, 0n], bounds),
    });
    const order = relay.candidates();
    expect(order.map((r) => r.relayer)).toEqual([large.listing, small.listing, unstaked.listing]);
    expect(bounds).toEqual([4n, 1n]);
    const req = request();
    expect((await relay.submit(req, order)).relayer).toBe(large.listing);
    expect(req.prepares).toEqual([110n]);
    expect(unstaked.posts).toHaveLength(0);
  });

  it('follows a draw the app made earlier, so the fee it showed is the fee proved', async () => {
    const cheap = await relayer(100n, accepting());
    const inBand = await relayer(110n, accepting());
    const relay = client([cheap, inBand], [], 2_000, { randomBelow: scripted([1n]) });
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
      randomBelow: scripted([2n, 1n]),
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
      randomBelow: scripted([0n, 1n]),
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
