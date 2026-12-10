import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { JUBJUB_ORDER, jubjubMul, SPEND_AUTH_GENERATOR, spendValidatingKey } from '../src/index';
import type { CompiledCircuit } from '../scripts/circom';
import { compileMain, constraintCount, outputs, releaseCurve, witness } from './circom-harness';
import { fieldElements } from './inputs';

afterAll(releaseCurve);

describe('circom SpendAuthKey: A = [ask]B on Jubjub', () => {
  let circuit: CompiledCircuit;

  beforeAll(async () => {
    circuit = await compileMain('spend_auth_key', 'jubjub.circom', '= SpendAuthKey()');
  });

  it('equals the TypeScript reference, edge scalars included', async () => {
    const scalars = [
      1n,
      2n,
      7n,
      8n,
      JUBJUB_ORDER - 1n,
      ...fieldElements('ask', 4).map((x) => (x % (JUBJUB_ORDER - 1n)) + 1n),
    ];
    for (const ask of scalars) {
      const a = spendValidatingKey(ask);
      expect(await outputs(circuit, { ask }, 2)).toEqual([a.u, a.v]);
    }
  });

  it('accepts any 252-bit scalar, including r_J and above, as another name for the same point', async () => {
    const ask = (1n << 252n) - 1n;
    const expected = jubjubMul(ask, SPEND_AUTH_GENERATOR);
    expect(await outputs(circuit, { ask }, 2)).toEqual([expected.u, expected.v]);
  });

  it('rejects a scalar of 2^252 or more', async () => {
    await expect(witness(circuit, { ask: 1n << 252n })).rejects.toThrow();
  });

  it('costs 1,002 constraints: 252 bit checks, 84 x 3 window lookups, 83 x 6 complete additions', async () => {
    expect(await constraintCount(circuit)).toBe(252 + 84 * 3 + 83 * 6);
  });
});
