/**
 * Round constants for Poseidon2 by the reference procedure: the Grain LFSR of the Poseidon paper (appendix F),
 * as in the Poseidon2 reference parameter script. Only `generate-constants.ts` and the tests use this;
 * the hash itself reads the generated constants, so wallets never ship the generator.
 */

export interface GrainSeed {
  /** 1 for a prime field. */
  field: number;
  /** 0 for x^alpha, the reference value for Poseidon2 instances. */
  sbox: number;
  /** Field size in bits. */
  n: number;
  t: number;
  roundsFull: number;
  roundsPartial: number;
}

function toBits(value: number, width: number): number[] {
  return Array.from({ length: width }, (_, i) => (value >> (width - 1 - i)) & 1);
}

export class Grain {
  private readonly state: number[];

  constructor(seed: GrainSeed) {
    this.state = [
      ...toBits(seed.field, 2),
      ...toBits(seed.sbox, 4),
      ...toBits(seed.n, 12),
      ...toBits(seed.t, 12),
      ...toBits(seed.roundsFull, 10),
      ...toBits(seed.roundsPartial, 10),
      ...Array<number>(30).fill(1),
    ];
    for (let i = 0; i < 160; i++) this.clock();
  }

  private clock(): number {
    const s = this.state;
    const bit = s[62]! ^ s[51]! ^ s[38]! ^ s[23]! ^ s[13]! ^ s[0]!;
    s.shift();
    s.push(bit);
    return bit;
  }

  /** Self-shrinking output: read bit pairs and emit the second bit when the first is 1. */
  private bit(): number {
    for (;;) {
      const first = this.clock();
      const second = this.clock();
      if (first === 1) return second;
    }
  }

  bits(count: number): bigint {
    let value = 0n;
    for (let i = 0; i < count; i++) value = (value << 1n) | BigInt(this.bit());
    return value;
  }

  /** Rejection sampling, as the reference does: draws >= p are discarded, never reduced. */
  fieldElement(p: bigint): bigint {
    const n = p.toString(2).length;
    for (;;) {
      const candidate = this.bits(n);
      if (candidate < p) return candidate;
    }
  }
}

/**
 * Poseidon2 round constants in the reference layout: one row of t per round, with partial rounds holding a single
 * Grain constant in cell 0 and t - 1 zeros (R_F * t + R_P draws in round order).
 */
export function poseidon2RoundConstants(
  p: bigint,
  t: number,
  roundsFull: number,
  roundsPartial: number,
): bigint[][] {
  const grain = new Grain({
    field: 1,
    sbox: 0,
    n: p.toString(2).length,
    t,
    roundsFull,
    roundsPartial,
  });
  const half = roundsFull / 2;
  const rows: bigint[][] = [];
  for (let round = 0; round < roundsFull + roundsPartial; round++) {
    const partial = round >= half && round < half + roundsPartial;
    rows.push(
      partial
        ? [grain.fieldElement(p), ...Array<bigint>(t - 1).fill(0n)]
        : Array.from({ length: t }, () => grain.fieldElement(p)),
    );
  }
  return rows;
}
