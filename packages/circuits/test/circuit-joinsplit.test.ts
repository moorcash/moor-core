import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as snarkjs from 'snarkjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { invert, mod } from '../src/field';
import {
  BLS12_381_R,
  PUBLIC_INPUTS,
  buildJoinSplit,
  dummyNullifier,
  nullifier,
} from '../src/index';
import type { CircuitInput, JoinSplitWitness } from '../src/index';
import { BUILD_DIR, CIRCUITS_DIR, compileCircuit } from '../scripts/circom';
import type { CompiledCircuit } from '../scripts/circom';
import {
  constraintCount,
  failingConstraints,
  releaseCurve,
  satisfiesR1cs,
  transplantWitness,
  witness,
  witnessIndex,
} from './circom-harness';
import {
  DOMAIN,
  ETHER,
  FEE_LANE_MOOR_FEE,
  NATIVE,
  TOKEN,
  alice,
  bob,
  dummyInput,
  ext,
  notes,
  output,
  rawCommitment,
  scenarios,
  transaction,
  tree,
  zeroOutput,
} from './joinsplit-fixtures';

afterAll(releaseCurve);

const R = BLS12_381_R;
const TWO_128 = 1n << 128n;

/**
 * Every soundness check of the circuit, as source lines. The tests compile a copy of the circuit without them
 * ("unchecked"), so it computes a witness for any input; each forged witness is then evaluated against the real
 * R1CS, which shows the constraints reject it, not only the witness generator's asserts.
 */
const CHECKS: Record<string, string[]> = {
  'bits.circom': ['    sum === in;'],
  'joinsplit.circom': [
    '    value * (root - path.root) === 0;',
    '    value * isDummy === 0;',
    '        nullifier[i] === spend[i].nullifier;',
    '        diff * nullifierDiffInverse[k] === 1;',
    '        commitment[j] === newNote[j].commitment;',
    '    publicAmountNegative * (publicAmountNegative - 1) === 0;',
    '    inValue[0] + inValue[1] + publicAmount === outValue[0] + outValue[1];',
    '    publicAmount * (publicAsset - assetId) === 0;',
    '    inValue[FEE] === outValue[FEE] + relayerFee + refund + feeLaneMoorFee;',
  ],
};

function lineRegExp(line: string): RegExp {
  return new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n`, 'gm');
}

async function compileUnchecked(): Promise<CompiledCircuit> {
  const dir = join(BUILD_DIR, 'test', 'joinsplit_unchecked_src');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // Every library file is copied, so the copy's includes resolve inside `dir` (circom looks next to the including
  // file before the -l path) and no original template is pulled in next to its weakened twin.
  for (const file of readdirSync(CIRCUITS_DIR).filter((f) => f.endsWith('.circom'))) {
    let source = readFileSync(join(CIRCUITS_DIR, file), 'utf8');
    for (const line of CHECKS[file] ?? []) {
      expect(source.match(lineRegExp(line)), `${file}: ${line}`).toHaveLength(1);
      source = source.replace(lineRegExp(line), '');
    }
    writeFileSync(join(dir, file), source);
  }
  const main = readFileSync(join(CIRCUITS_DIR, 'main', 'joinsplit_32.circom'), 'utf8');
  writeFileSync(join(dir, 'joinsplit_32_unchecked.circom'), main);
  // --O0 keeps every signal in the witness, so it can be copied by name into the real circuit's layout.
  return compileCircuit(
    join(dir, 'joinsplit_32_unchecked.circom'),
    join(BUILD_DIR, 'test', 'joinsplit_32_unchecked'),
    'O0',
  );
}

function clone(input: CircuitInput): CircuitInput {
  return structuredClone(input);
}

/** Replaces the output values and recomputes their commitments without the u128 check, as a forger would. */
function withOutputValues(tx: JoinSplitWitness, values: bigint[]): CircuitInput {
  const input = clone(tx.input);
  input.outValue = values;
  input.commitment = tx.outputs.map((note, j) => rawCommitment({ ...note, value: values[j]! }));
  return input;
}

describe('circom JoinSplit(32), two lanes', () => {
  let circuit: CompiledCircuit;
  let unchecked: CompiledCircuit;

  beforeAll(async () => {
    circuit = await compileCircuit(
      join(CIRCUITS_DIR, 'main', 'joinsplit_32.circom'),
      join(BUILD_DIR, 'test', 'joinsplit_32'),
    );
    unchecked = await compileUnchecked();
  });

  describe.each(Object.entries(scenarios))('accepts %s', (_, build) => {
    it('with a witness that satisfies the R1CS and public inputs equal to the TypeScript values', async () => {
      const tx = build();
      const w = await witness(circuit, tx.input);
      expect(await satisfiesR1cs(circuit, w)).toBe(true);
      // No outputs in main, so the public inputs are w[1..15] in declaration order.
      expect(w.slice(1, 1 + PUBLIC_INPUTS.length)).toEqual(tx.publicSignals);
    });
  });

  it('has the documented public inputs and constraint count', async () => {
    const info = await snarkjs.r1cs.info(circuit.r1cs);
    expect(info.nPubInputs).toBe(PUBLIC_INPUTS.length);
    expect(info.nOutputs).toBe(0);
    // spend key 1,002 + owner key 480 + 3 x 9,315 per input + 3 x 1,328 per output + 519 lane checks.
    expect(await constraintCount(circuit)).toBe(33_930);
  });

  it('puts every public input in at least one constraint', async () => {
    const r1cs = await snarkjs.r1cs.exportJson(circuit.r1cs);
    for (let i = 1; i <= PUBLIC_INPUTS.length; i++) {
      const used = r1cs.constraints.some((c) => c.some((lc) => String(i) in lc));
      expect(used, PUBLIC_INPUTS[i - 1]).toBe(true);
    }
  });

  it('copies an honest witness from the unchecked circuit faithfully', async () => {
    const tx = scenarios.relayedWithdrawalWithRefund();
    const w = transplantWitness(unchecked, await witness(unchecked, tx.input), circuit);
    expect(await satisfiesR1cs(circuit, w)).toBe(true);
  });

  it('binds ext_data_hash: the same witness with another hash breaks exactly one constraint', async () => {
    const tx = scenarios.relayedSend();
    const w = await witness(circuit, tx.input);
    w[witnessIndex(circuit, 'main.extDataHash')] =
      tx.publicSignals[PUBLIC_INPUTS.indexOf('extDataHash')]! + 1n;
    expect(await failingConstraints(circuit, w)).toHaveLength(1);
  });

  // Regression: before the dummy offset, a zero-value dummy that copied the rho and position of Alice's real note
  // under her nk (a full viewing key holder's knowledge) published that note's nullifier and burned it without ask.
  it("gives a zero-value dummy copying Alice's note a nullifier other than the note's", async () => {
    const tx = burnAttempt();
    const { note, position } = notes.token700;
    const w = await witness(circuit, tx.input);
    expect(await satisfiesR1cs(circuit, w)).toBe(true);
    expect(tx.nullifiers[0]).toBe(dummyNullifier(DOMAIN, alice.key.nk, note.rho, BigInt(position)));
    expect(tx.nullifiers[0]).not.toBe(nullifier(DOMAIN, alice.key.nk, note.rho, BigInt(position)));
    expect(tx.nullifiers[0]).not.toBe(scenarios.selfSubmittedSend().nullifiers[0]);
  });

  const forgeries: Record<string, () => CircuitInput> = {
    "a zero-value dummy that claims the nullifier of Alice's real note (burn without ask)": () => {
      const input = clone(burnAttempt().input);
      (input.nullifier as bigint[])[0] = scenarios.selfSubmittedSend().nullifiers[0];
      return input;
    },
    'main-lane value inflation': () =>
      transaction(
        {
          mainInputs: [notes.token700, notes.token300],
          mainOutputs: [
            output('i1', 600_000_001n, bob.owner(9n)),
            output('i2', 400_000_000n, alice.owner(5n)),
          ],
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'fee-lane value inflation': () => {
      const tx = scenarios.relayedSend();
      return withOutputValues(tx, [
        tx.outputs[0].value,
        tx.outputs[1].value,
        tx.outputs[2].value + 1n,
      ]);
    },
    'a native note mixed into the token main lane': () =>
      transaction(
        {
          mainInputs: [notes.token700, notes.nativeHalf],
          mainOutputs: [output('m1', 700_000_000n + ETHER / 2n, alice.owner(5n)), zeroOutput('m2')],
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'a main-lane output of another asset': () => {
      const tx = scenarios.selfSubmittedSend();
      const input = clone(tx.input);
      (input.commitment as bigint[])[1] = rawCommitment({ ...tx.outputs[1], assetId: NATIVE });
      return input;
    },
    'a token note in the fee lane': () =>
      transaction(
        {
          mainInputs: [dummyInput('a', TOKEN), dummyInput('bb', TOKEN)],
          mainOutputs: [zeroOutput('t1'), zeroOutput('t2')],
          feeInput: notes.token300,
          feeOutput: output('t3', 300_000_000n - 1_000n, alice.owner(6n)),
        },
        ext({ relayerFee: 1_000n }),
      ).input,
    'the same note in both main inputs': () =>
      transaction(
        {
          mainInputs: [notes.token700, notes.token700],
          mainOutputs: [output('d1', 1_400_000_000n, alice.owner(5n)), zeroOutput('d2')],
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'a wrong Merkle path': () => {
      const input = clone(scenarios.selfSubmittedSend().input);
      const path = (input.inPathElements as bigint[][])[0]!;
      path[5] = (path[5]! + 1n) % R;
      return input;
    },
    'a nullifier for another position than the path (position binding)': () => {
      const input = clone(scenarios.selfSubmittedSend().input);
      const { note, position } = notes.token700;
      (input.nullifier as bigint[])[0] = nullifier(
        DOMAIN,
        alice.key.nk,
        note.rho,
        BigInt(position + 1),
      );
      return input;
    },
    "another key spending Alice's notes": () =>
      transaction(
        {
          key: bob.key,
          mainInputs: [notes.token700, notes.token300],
          mainOutputs: [output('k1', 1_000_000_000n, bob.owner(9n)), zeroOutput('k2')],
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    "Alice's ask with nk + 1 (ADR-0009 U1)": () => {
      const input = clone(scenarios.selfSubmittedSend().input);
      input.nk = (alice.key.nk + 1n) % R;
      return input;
    },
    'output values that wrap past 2^128': () => {
      const tx = scenarios.selfSubmittedSend();
      return withOutputValues(tx, [TWO_128 + 1_000_000_000n, R - TWO_128, 0n]);
    },
    'spending an input of value 2^128': () =>
      transaction(
        {
          mainInputs: [notes.oversized, dummyInput('o', TOKEN)],
          mainOutputs: [
            output('o1', TWO_128 / 2n, alice.owner(5n)),
            output('o2', TWO_128 / 2n, alice.owner(5n)),
          ],
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'a negative relayer fee (r - 1) that mints in the fee lane': () => {
      const tx = scenarios.relayedSend();
      const input = withOutputValues(tx, [
        tx.outputs[0].value,
        tx.outputs[1].value,
        ETHER + 1n - FEE_LANE_MOOR_FEE,
      ]);
      input.relayerFee = R - 1n;
      return input;
    },
    'a fee-lane output that keeps the fee-lane MOOR fee (fee omitted from the notes)': () => {
      const tx = scenarios.relayedSend();
      return withOutputValues(tx, [
        tx.outputs[0].value,
        tx.outputs[1].value,
        tx.outputs[2].value + FEE_LANE_MOOR_FEE,
      ]);
    },
    'a fee-lane MOOR fee input of zero while the notes pay one': () => {
      const input = clone(scenarios.relayedSend().input);
      input.feeLaneMoorFee = 0n;
      return input;
    },
    'a fee-lane MOOR fee one above what the notes pay': () => {
      const input = clone(scenarios.relayedWithdrawalWithRefund().input);
      input.feeLaneMoorFee = FEE_LANE_MOOR_FEE + 1n;
      return input;
    },
    'a negative fee-lane MOOR fee (r - 1) that mints in the fee lane': () => {
      const tx = scenarios.relayedSend();
      const input = withOutputValues(tx, [
        tx.outputs[0].value,
        tx.outputs[1].value,
        ETHER - 3n * 10n ** 15n + 1n,
      ]);
      input.feeLaneMoorFee = R - 1n;
      return input;
    },
    'a dummy with a non-zero value outside the tree': () =>
      transaction(
        {
          mainInputs: [
            { ...dummyInput('z', TOKEN), note: { ...dummyInput('z', TOKEN).note, value: 500n } },
            notes.token300,
          ],
          mainOutputs: [output('z1', 300_000_500n, alice.owner(5n)), zeroOutput('z2')],
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'a withdrawal with the sign bit cleared (magnitude r - x)': () => {
      const input = clone(scenarios.relayedWithdrawalWithRefund().input);
      input.publicAmountNegative = 0n;
      return input;
    },
    'a deposit flagged negative': () => {
      const input = clone(scenarios.deposit().input);
      input.publicAmountNegative = 1n;
      return input;
    },
    'a deposit of 2^128 + 5': () =>
      buildJoinSplit({
        ...depositRequest(),
        publicAmount: TWO_128 + 5n,
        mainOutputs: [
          output('big1', TWO_128 / 2n + 3n, alice.owner(4n)),
          output('big2', TWO_128 / 2n + 2n, alice.owner(4n)),
        ],
      }).input,
    'a deposit of 2^128 + 5 with a non-boolean sign that makes the magnitude 5': () => {
      const input = clone(
        buildJoinSplit({
          ...depositRequest(),
          publicAmount: TWO_128 + 5n,
          mainOutputs: [
            output('big1', TWO_128 / 2n + 3n, alice.owner(4n)),
            output('big2', TWO_128 / 2n + 2n, alice.owner(4n)),
          ],
        }).input,
      );
      // amount * (1 - 2s) = 5  =>  s = (1 - 5 / amount) / 2.
      const amount = TWO_128 + 5n;
      input.publicAmountNegative = mod((1n - 5n * invert(amount)) * invert(2n));
      return input;
    },
  };

  describe.each(Object.entries(forgeries))('rejects %s', (_, forge) => {
    it('in the witness generator and in the R1CS', async () => {
      const input = forge();
      await expect(witness(circuit, input)).rejects.toThrow();
      const forged = transplantWitness(unchecked, await witness(unchecked, input), circuit);
      expect((await failingConstraints(circuit, forged)).length).toBeGreaterThan(0);
    });
  });
});

/** A deposit to Bob by someone who knows Alice's nk but not her ask, with main input 0 a zero-value copy of her note. */
function burnAttempt(): JoinSplitWitness {
  const victim = notes.token700;
  return transaction(
    {
      key: { ask: 123_456_789n, nk: alice.key.nk },
      mainInputs: [{ ...victim, note: { ...victim.note, value: 0n } }, dummyInput('bb', TOKEN)],
      mainOutputs: [output('burn', 1_000_000_000n, bob.owner(9n)), zeroOutput('burn-pad')],
      feeInput: dummyInput('fee', NATIVE),
      feeOutput: zeroOutput('fee'),
    },
    ext({ extAmount: 1_000_000_000n, token: 1n }),
  );
}

function depositRequest() {
  return {
    domain: DOMAIN,
    tree,
    key: alice.key,
    assetId: TOKEN,
    feeAsset: NATIVE,
    mainInputs: [dummyInput('a', TOKEN), dummyInput('bb', TOKEN)] as const,
    feeInput: dummyInput('fee', NATIVE),
    mainOutputs: [zeroOutput('p1'), zeroOutput('p2')] as const,
    feeOutput: zeroOutput('fee'),
    publicAmount: 0n,
    publicAsset: TOKEN,
    relayerFee: 0n,
    refund: 0n,
    feeLaneMoorFee: 0n,
    extDataHash: 1n,
  };
}
