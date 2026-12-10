/**
 * Random beacons. A beacon is the last step of each phase and removes the last contributor's ability to bias the
 * result. The rule (trusted-setup.md 3.2 step 4): freeze and publish the final contribution, then announce a future
 * drand round, then apply it once drand has emitted it. A value public before the last contribution would let that
 * contributor grind.
 */
import { createHash } from 'node:crypto';

import type { BeaconAnnouncement, BeaconRecord, Step } from './transcript';
import { now } from './transcript';

/** League of Entropy mainnet `quicknet` (https://api.drand.sh/<hash>/info, read 2026-12-10). */
export const DRAND_QUICKNET = {
  chainHash: '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971',
  genesisTime: 1_692_803_367,
  period: 3,
} as const;

/** Fixed and public, so a dry run is reproducible. It is not random, which is the point: dry runs prove nothing. */
const TEST_BEACON_VALUE = createHash('sha256')
  .update('MOOR DRY RUN test beacon: public, fixed, not random')
  .digest('hex');

export function drandRoundTime(round: number): Date {
  return new Date((DRAND_QUICKNET.genesisTime + (round - 1) * DRAND_QUICKNET.period) * 1000);
}

function lastContributionTime(steps: readonly Step[]): Date {
  const last = steps.at(-1);
  if (!last || last.kind !== 'contribution') {
    throw new Error('announce a beacon only after the last contribution is accepted');
  }
  return new Date(last.at);
}

export function announce(
  steps: readonly Step[],
  options: {
    source: string;
    round?: number | undefined;
    iterationsExp: number;
    minLeadMinutes: number;
    dryRun: boolean;
  },
): BeaconAnnouncement {
  if (options.iterationsExp < 10 || options.iterationsExp > 63) {
    throw new Error('snarkjs takes 10 to 63 beacon iterations (exponent)');
  }
  const frozenAt = lastContributionTime(steps);
  if (options.source === 'test') {
    if (!options.dryRun) throw new Error('the test beacon is for dry runs only');
    return {
      source: 'test',
      emitsAt: now(),
      announcedAt: now(),
      iterationsExp: options.iterationsExp,
    };
  }
  if (options.source !== 'drand-quicknet')
    throw new Error(`unknown beacon source ${options.source}`);
  if (!options.round || options.round < 1)
    throw new Error('--round is required for drand-quicknet');
  const emitsAt = drandRoundTime(options.round);
  const earliest = Date.now() + options.minLeadMinutes * 60_000;
  if (emitsAt.getTime() < earliest || emitsAt <= frozenAt) {
    throw new Error(
      `drand round ${options.round} emits at ${emitsAt.toISOString()}; pick a round at least ${options.minLeadMinutes} minutes ahead`,
    );
  }
  return {
    source: 'drand-quicknet',
    round: options.round,
    chainHash: DRAND_QUICKNET.chainHash,
    emitsAt: emitsAt.toISOString(),
    announcedAt: now(),
    iterationsExp: options.iterationsExp,
  };
}

/** Checks the published value against the announcement and returns what the transcript records. */
export function resolve(
  announcement: BeaconAnnouncement | undefined,
  value: { randomness?: string | undefined; signature?: string | undefined },
): BeaconRecord {
  if (!announcement) throw new Error('announce the beacon first (beacon-announce)');
  if (announcement.source === 'test') return { ...announcement, value: TEST_BEACON_VALUE };
  if (Date.now() < Date.parse(announcement.emitsAt)) {
    throw new Error(`drand round ${announcement.round} is not out until ${announcement.emitsAt}`);
  }
  const randomness = value.randomness?.toLowerCase();
  const signature = value.signature?.toLowerCase();
  if (
    !randomness ||
    !signature ||
    !/^[0-9a-f]{64}$/.test(randomness) ||
    !/^[0-9a-f]+$/.test(signature)
  ) {
    throw new Error("pass the round's --randomness and --signature (hex) from drand");
  }
  checkDrandRandomness(randomness, signature);
  return { ...announcement, value: randomness, signature };
}

/**
 * drand's randomness is SHA-256 of the round signature. This ties the value to the signature; that the signature is
 * the League of Entropy's for that round is checked with drand's own client (see the README), not here.
 */
export function checkDrandRandomness(randomness: string, signature: string): void {
  const expected = createHash('sha256').update(Buffer.from(signature, 'hex')).digest('hex');
  if (expected !== randomness) throw new Error('drand randomness is not SHA-256 of the signature');
}

export function checkBeaconRecord(beacon: BeaconRecord, frozenAt: string, dryRun: boolean): void {
  if (beacon.source === 'test') {
    if (!dryRun) throw new Error('the test beacon is for dry runs only');
    if (beacon.value !== TEST_BEACON_VALUE) throw new Error('test beacon value differs');
    return;
  }
  if (beacon.chainHash !== DRAND_QUICKNET.chainHash || beacon.round === undefined) {
    throw new Error('beacon is not a drand quicknet round');
  }
  if (drandRoundTime(beacon.round).toISOString() !== beacon.emitsAt)
    throw new Error('beacon round time differs');
  if (!(Date.parse(beacon.announcedAt) < Date.parse(beacon.emitsAt))) {
    throw new Error('beacon was announced after its round was out');
  }
  if (!(Date.parse(frozenAt) <= Date.parse(beacon.announcedAt))) {
    throw new Error('beacon was announced before the last contribution');
  }
  checkDrandRandomness(beacon.value, beacon.signature ?? '');
}
