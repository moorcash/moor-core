import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as snarkjs from 'snarkjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { invert, mod } from '../src/field';
import {
  BLS12_381_R,
  FEE_OUTPUT_SLOT,
  depositLabel,
  mixLabel,
  noteCommitment,
  noteOwnerCommitment,
  noteRcm,
  outputRho,
  NOTE_COMMITMENT_TAG,
  PUBLIC_INPUTS,
  buildJoinSplit,
  dummyNullifier,
  hash,
  nullifier,
} from '../src/index';
import type { CircuitInput, JoinSplitRequest, JoinSplitWitness } from '../src/index';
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
  ALICE_LABEL,
  DOMAIN,
  ETHER,
  OTHER_LABEL,
  SURPLUS,
  associationTree,
  NATIVE,
  SWAP_MIN_OUT,
  TOKEN,
  TOKEN_B,
  alice,
  bob,
  dummyInput,
  ext,
  flatCommitment,
  mainOutputs,
  notes,
  output,
  outputOut,
  rawCommitment,
  rawOwnerCommitment,
  scenarios,
  swapFeeOf,
  transaction,
  tree,
  zeroOutput,
} from './joinsplit-fixtures';

const noFeeLane = { feeInput: dummyInput('fee', NATIVE), feeOutput: zeroOutput('fee') };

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
    '    in * out === 0;',
    '        nullifier[i] === spend[i].nullifier;',
    '        diff * nullifierDiffInverse[k] === 1;',
    '        outSelector[j] * (outSelector[j] - 1) === 0;',
    '        commitment[j] === newNote[j].commitment;',
    '    publicAmountNegative * (publicAmountNegative - 1) === 0;',
    '    inValue[0] + inValue[1] + publicAmount === mainOutIn;',
    '    publicAmount * (publicAsset - assetId) === 0;',
    '    publicAmountOut === mainOutOut;',
    '    publicAmountOut * (publicAssetOut - assetOut) === 0;',
    '    inValue[FEE_IN] === outValue[FEE_OUT] + relayerFee + refund;',
    '    checkMain * (assocRoot - assoc[0].root) === 0;',
    '    checkFee * (assocRoot - assoc[1].root) === 0;',
    '    publicAmountOut * (surplusP - surplus.out) === 0;',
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

/** The given output values with every other output kept, for the fee-lane forgeries. */
function feeOutputValue(tx: JoinSplitWitness, value: bigint): bigint[] {
  return tx.outputs.map((note, j) => (j === FEE_OUTPUT_SLOT ? value : note.value));
}

/** One output's commitment replaced, the rest of the witness unchanged. */
function withCommitment(tx: JoinSplitWitness, j: number, commitment: bigint): CircuitInput {
  const input = clone(tx.input);
  (input.commitment as bigint[])[j] = commitment;
  return input;
}

describe('circom JoinSplit(32), two lanes, two assets in the main lane', () => {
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
      // No outputs in main, so the public inputs are w[1..20] in declaration order.
      expect(w.slice(1, 1 + PUBLIC_INPUTS.length)).toEqual(tx.publicSignals);
    });
  });

  it('has the documented public inputs and constraint count', async () => {
    const info = await snarkjs.r1cs.info(circuit.r1cs);
    expect(info.nPubInputs).toBe(PUBLIC_INPUTS.length);
    expect(info.nOutputs).toBe(0);
    // 38,647 before ADR-0034, less the fee-lane MOOR fee's range check (ADR-0033), plus two association paths at
    // depth 24, the deposit and mixed labels, the label switches and the bound surplus P (ADR-0034).
    expect(await constraintCount(circuit)).toBe(52_074);
    // The UNSAFE test keys and the ceremony are sized at 2^16 (ADR-0024 C3, ADR-0030 P3).
    expect(52_074 + PUBLIC_INPUTS.length + 1).toBeLessThanOrEqual(2 ** 16);
  });

  it('is the circuit ADR-0038 froze: its sources, its r1cs and its public-input order', () => {
    const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    const frozen: Record<string, string> = {
      'main/joinsplit_32.circom':
        '94f9f1db37c23247f3fb3b7bb22c71463f7307e53f875d880474de146c550899',
      'joinsplit.circom': 'fca7a49d5bfeaf7c38ee1cf5cb1e1ac594f6ae9f06bf901c53dfd45bad6d6e81',
      'merkle.circom': '6a81c8e0c2817a1ecf577d7276690202cbf8bdff6347ad6a6995b198eb212651',
      'poseidon2.circom': 'f027629520d70f2de31fefc62874a801f3a44ccbfccb89f06f7246f8b726b2e5',
      'poseidon2_constants.circom':
        '1b6bd0015f62f80ef32114029b08db06599ea6f74b2ec2000865f6d4b4296a68',
      'jubjub.circom': 'a362f0cbd94f49f16e3d3fa337fb9e51d3549ea9306076983cfb77e166bdd013',
      'bits.circom': 'ae999203c1221bb61797a4b16e172c1dc30f643468bebe2237e3d017c3ca418f',
    };
    for (const [file, hash] of Object.entries(frozen)) {
      // Line endings as committed: a checkout that turned LF into CRLF would hash differently.
      const text = readFileSync(join(CIRCUITS_DIR, file), 'utf8').replace(/\r\n/g, '\n');
      expect(createHash('sha256').update(text).digest('hex'), file).toBe(hash);
    }
    expect(sha256(circuit.r1cs)).toBe(
      '0af6ab281133c2fddf9bf247209dd8ebf4d520c4e31ae7f275d15bf7085a8795',
    );
    expect(PUBLIC_INPUTS).toEqual([
      'root',
      'nullifier[0]',
      'nullifier[1]',
      'nullifier[2]',
      'commitment[0]',
      'commitment[1]',
      'commitment[2]',
      'commitment[3]',
      'commitment[4]',
      'publicAmount',
      'publicAsset',
      'publicAmountOut',
      'publicAssetOut',
      'relayerFee',
      'refund',
      'feeAsset',
      'extDataHash',
      'domain',
      'assocRoot',
      'surplusP',
    ]);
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

  it('keeps publicAmountOut at 0 for deposit, send and withdrawal and binds it on a swap', () => {
    const at = (tx: JoinSplitWitness, name: (typeof PUBLIC_INPUTS)[number]) =>
      tx.publicSignals[PUBLIC_INPUTS.indexOf(name)];
    for (const build of [
      scenarios.deposit,
      scenarios.selfSubmittedSend,
      scenarios.relayedSend,
      scenarios.relayedWithdrawalWithRefund,
      scenarios.selfSubmittedNativeWithdrawal,
    ]) {
      const tx = build();
      expect(at(tx, 'publicAmountOut')).toBe(0n);
      expect(at(tx, 'publicAssetOut')).toBe(0n);
    }
    const swap = scenarios.relayedSwapWithChange();
    expect(at(swap, 'publicAmountOut')).toBe(SWAP_MIN_OUT);
    expect(at(swap, 'publicAssetOut')).toBe(TOKEN_B);
    expect(swap.outputs.map((n) => n.assetId)).toEqual([TOKEN, TOKEN_B, TOKEN_B, TOKEN_B, NATIVE]);
    expect(scenarios.swapToNativeWithoutChange().outputs.map((n) => n.assetId)).toEqual([
      NATIVE,
      NATIVE,
      NATIVE,
      NATIVE,
      NATIVE,
    ]);
  });

  it('rejects a selector of 2 on a zero-value output through its boolean constraint alone', async () => {
    // With value 0 and the commitment made in asset 2 assetOut - assetId, every other check still holds.
    const tx = scenarios.deposit();
    const input = clone(tx.input);
    (input.outSelector as bigint[])[3] = 2n;
    (input.commitment as bigint[])[3] = rawCommitment({
      ...tx.outputs[3],
      assetId: mod(2n * (input.assetOut as bigint) - TOKEN),
    });
    await expect(witness(circuit, input)).rejects.toThrow();
    const forged = transplantWitness(unchecked, await witness(unchecked, input), circuit);
    expect(await failingConstraints(circuit, forged)).toHaveLength(1);
  });

  it('rejects a selector of r - 1 that moves an output-asset value into the input asset through its boolean constraint alone', async () => {
    // s = -1 counts 2v on the input-asset side and -v on the output-asset side. The public amounts, the sign of
    // publicAmount and the commitment (made in asset 2 assetId - assetOut) are all moved to match, so only the boolean
    // check on the selector stands between this witness and a valid proof. The positive public amount now reads as a
    // deposit next to real inputs, so the forger also gives the main outputs and the surplus the mixed label.
    const tx = scenarios.relayedSwapWithChange();
    const input = clone(tx.input);
    const v = tx.outputs[1].value;
    const label = mixLabel(ALICE_LABEL, depositLabel(DOMAIN, tx.nullifiers[0], 0n));
    (input.outSelector as bigint[])[1] = R - 1n;
    input.commitment = tx.outputs.map((note, j) =>
      j === FEE_OUTPUT_SLOT
        ? tx.commitments[j]
        : rawCommitment({
            ...note,
            label,
            assetId: j === 1 ? mod(2n * TOKEN - TOKEN_B) : note.assetId,
          }),
    );
    const rho = outputRho(tx.nullifiers, 5);
    input.surplusP = noteOwnerCommitment(SURPLUS.owner, rho, noteRcm(SURPLUS.rseed, rho), label);
    input.publicAmountOut = SWAP_MIN_OUT - 2n * v;
    const publicAmount = -(R - (input.publicAmount as bigint)) + 2n * v;
    expect(publicAmount).toBeGreaterThan(0n);
    input.publicAmount = mod(publicAmount);
    input.publicAmountNegative = 0n;
    await expect(witness(circuit, input)).rejects.toThrow();
    const forged = transplantWitness(unchecked, await witness(unchecked, input), circuit);
    expect(await failingConstraints(circuit, forged)).toHaveLength(1);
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
    'a withdrawal proven against a set that does not hold its label': () =>
      transaction(
        {
          mainInputs: [notes.token700, notes.token300],
          mainOutputs: mainOutputs('wx', output('wx-change', 400_000_000n, alice.owner(5n))),
          ...noFeeLane,
          association: { tree: associationTree(OTHER_LABEL), mainPosition: 0, feePosition: 0 },
        },
        ext({ extAmount: -600_000_000n, token: 1n, recipient: 7n }),
      ).input,
    'outputs that take a listed label their inputs do not carry': () => {
      const tx = scenarios.relayedSend();
      const input = clone(tx.input);
      input.commitment = tx.outputs
        .map((note, j) => (j === FEE_OUTPUT_SLOT ? note : { ...note, label: OTHER_LABEL }))
        .map((note) => rawCommitment(note));
      return input;
    },
    "a deposit next to a real note whose outputs keep the real note's label": () => {
      const tx = transaction(
        {
          mainInputs: [notes.token700, dummyInput('bb', TOKEN)],
          mainOutputs: mainOutputs('dr', output('dr', 700_000_001n, alice.owner(5n))),
          ...noFeeLane,
        },
        ext({ extAmount: 1n, token: 1n }),
      );
      const input = clone(tx.input);
      input.commitment = tx.outputs.map((note, j) =>
        rawCommitment(j === FEE_OUTPUT_SLOT ? note : { ...note, label: ALICE_LABEL }),
      );
      return input;
    },
    'a swap whose public surplusP is not the bound P': () => {
      const input = clone(scenarios.relayedSwapWithChange().input);
      input.surplusP = (input.surplusP as bigint) + 1n;
      return input;
    },
    "a zero-value dummy that claims the nullifier of Alice's real note (burn without ask)": () => {
      const input = clone(burnAttempt().input);
      (input.nullifier as bigint[])[0] = scenarios.selfSubmittedSend().nullifiers[0];
      return input;
    },
    'main-lane value inflation': () =>
      transaction(
        {
          mainInputs: [notes.token700, notes.token300],
          mainOutputs: mainOutputs(
            'i',
            output('i1', 600_000_001n, bob.owner(9n)),
            output('i2', 400_000_000n, alice.owner(5n)),
          ),
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'fee-lane value inflation': () => {
      const tx = scenarios.relayedSend();
      return withOutputValues(tx, feeOutputValue(tx, tx.outputs[FEE_OUTPUT_SLOT].value + 1n));
    },
    'a native note mixed into the token main lane': () =>
      transaction(
        {
          mainInputs: [notes.token700, notes.nativeHalf],
          mainOutputs: mainOutputs('m', output('m1', 700_000_000n + ETHER / 2n, alice.owner(5n))),
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'a main-lane output of another asset': () => {
      const tx = scenarios.selfSubmittedSend();
      return withCommitment(tx, 1, rawCommitment({ ...tx.outputs[1], assetId: NATIVE }));
    },
    'a token note in the fee lane': () =>
      transaction(
        {
          mainInputs: [dummyInput('a', TOKEN), dummyInput('bb', TOKEN)],
          mainOutputs: mainOutputs('t'),
          feeInput: notes.token300,
          feeOutput: output('t3', 300_000_000n - 1_000n, alice.owner(6n)),
        },
        ext({ relayerFee: 1_000n }),
      ).input,
    'the same note in both main inputs': () =>
      transaction(
        {
          mainInputs: [notes.token700, notes.token700],
          mainOutputs: mainOutputs('d', output('d1', 1_400_000_000n, alice.owner(5n))),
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
          mainOutputs: mainOutputs('k', output('k1', 1_000_000_000n, bob.owner(9n))),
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
      return withOutputValues(tx, [TWO_128 + 1_000_000_000n, R - TWO_128, 0n, 0n, 0n]);
    },
    'spending an input of value 2^128': () =>
      transaction(
        {
          mainInputs: [notes.oversized, dummyInput('o', TOKEN)],
          mainOutputs: mainOutputs(
            'o',
            output('o1', TWO_128 / 2n, alice.owner(5n)),
            output('o2', TWO_128 / 2n, alice.owner(5n)),
          ),
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'a negative relayer fee (r - 1) that mints in the fee lane': () => {
      const tx = scenarios.relayedSend();
      const input = withOutputValues(tx, feeOutputValue(tx, ETHER + 1n));
      input.relayerFee = R - 1n;
      return input;
    },
    'a dummy with a non-zero value outside the tree': () =>
      transaction(
        {
          mainInputs: [
            { ...dummyInput('z', TOKEN), note: { ...dummyInput('z', TOKEN).note, value: 500n } },
            notes.token300,
          ],
          mainOutputs: mainOutputs('z', output('z1', 300_000_500n, alice.owner(5n))),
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
        mainOutputs: mainOutputs(
          'big',
          output('big1', TWO_128 / 2n + 3n, alice.owner(4n)),
          output('big2', TWO_128 / 2n + 2n, alice.owner(4n)),
        ),
      }).input,
    'a deposit of 2^128 + 5 with a non-boolean sign that makes the magnitude 5': () => {
      const input = clone(
        buildJoinSplit({
          ...depositRequest(),
          publicAmount: TWO_128 + 5n,
          mainOutputs: mainOutputs(
            'big',
            output('big1', TWO_128 / 2n + 3n, alice.owner(4n)),
            output('big2', TWO_128 / 2n + 2n, alice.owner(4n)),
          ),
        }).input,
      );
      // amount * (1 - 2s) = 5  =>  s = (1 - 5 / amount) / 2.
      const amount = TWO_128 + 5n;
      input.publicAmountNegative = mod((1n - 5n * invert(amount)) * invert(2n));
      return input;
    },

    // The nested commitment (ADR-0030 P2).
    'an output committed with the flat commitment ADR-0030 replaced': () => {
      const tx = scenarios.selfSubmittedSend();
      return withCommitment(tx, 0, flatCommitment(tx.outputs[0]));
    },
    'an output whose P is built on a rho other than the circuit-derived one': () => {
      const tx = scenarios.selfSubmittedSend();
      const note = tx.outputs[0];
      const p = rawOwnerCommitment({ ...note, rho: (note.rho + 1n) % R });
      return withCommitment(
        tx,
        0,
        hash(NOTE_COMMITMENT_TAG, [DOMAIN, note.value, note.assetId, p]),
      );
    },
    'an output whose P names another owner than the witness': () => {
      const tx = scenarios.selfSubmittedSend();
      return withCommitment(tx, 0, rawCommitment({ ...tx.outputs[0], owner: alice.owner(5n) }));
    },
    'spending a leaf that holds the flat commitment of the note': () =>
      transaction(
        {
          mainInputs: [notes.flat, dummyInput('fl', TOKEN)],
          mainOutputs: mainOutputs('fl', output('fl1', 250_000_000n, alice.owner(5n))),
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({}),
      ).input,
    'an output in the fifth slot committed as a main-lane note instead of the fee lane': () => {
      const tx = scenarios.relayedSend();
      return withCommitment(
        tx,
        FEE_OUTPUT_SLOT,
        rawCommitment({ ...tx.outputs[FEE_OUTPUT_SLOT], assetId: TOKEN }),
      );
    },
    'a value inflated in the third main output': () => {
      const tx = scenarios.relayedSwapWithChange();
      return withOutputValues(
        tx,
        tx.outputs.map((note, j) => (j === 2 ? note.value + 1n : note.value)),
      );
    },
    'a value inflated in the fourth main output of a send': () => {
      const tx = scenarios.selfSubmittedSend();
      return withOutputValues(
        tx,
        tx.outputs.map((note, j) => (j === 3 ? note.value + 1n : note.value)),
      );
    },

    // The output asset (ADR-0030 P1).
    'output-asset notes adding up to one more than publicAmountOut': () => {
      const tx = scenarios.relayedSwapWithChange();
      return withOutputValues(
        tx,
        tx.outputs.map((note, j) => (j === 1 ? note.value + 1n : note.value)),
      );
    },
    'a publicAmountOut one above the output-asset notes': () => {
      const input = clone(scenarios.relayedSwapWithChange().input);
      input.publicAmountOut = SWAP_MIN_OUT + 1n;
      return input;
    },
    'an output-asset note committed in the input asset': () => {
      const tx = scenarios.relayedSwapWithChange();
      return withCommitment(tx, 2, rawCommitment({ ...tx.outputs[2], assetId: TOKEN }));
    },
    'an output-asset note committed in a third asset': () => {
      const tx = scenarios.relayedSwapWithChange();
      return withCommitment(tx, 3, rawCommitment({ ...tx.outputs[3], assetId: NATIVE }));
    },
    'a publicAssetOut other than the output-asset notes': () => {
      const input = clone(scenarios.relayedSwapWithChange().input);
      input.publicAssetOut = TOKEN;
      return input;
    },
    'a swap whose input-asset change is one too high': () => {
      const tx = scenarios.relayedSwapWithChange();
      return withOutputValues(
        tx,
        tx.outputs.map((note, j) => (j === 0 ? note.value + 1n : note.value)),
      );
    },
    'a non-zero output-asset note while publicAmountOut is 0': () =>
      transaction(
        {
          assetOut: TOKEN_B,
          mainInputs: [dummyInput('a', TOKEN), dummyInput('bb', TOKEN)],
          mainOutputs: mainOutputs(
            'nz',
            output('nz-in', 1_000_000_000n, alice.owner(4n)),
            outputOut('nz-out', 5n, alice.owner(4n)),
          ),
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({ extAmount: 1_000_000_000n, token: 1n }),
      ).input,
    'output-asset notes adding up to 2^128 (publicAmountOut out of range)': () =>
      transaction(
        {
          assetOut: TOKEN_B,
          publicAmountOut: TWO_128,
          mainInputs: [notes.token700, notes.token300],
          mainOutputs: [
            output('ov-change', 400_000_000n, alice.owner(5n)),
            outputOut('ov-1', TWO_128 / 2n, bob.owner(9n)),
            outputOut('ov-2', TWO_128 / 2n, alice.owner(11n)),
            zeroOutput('ov-pad'),
          ],
          feeInput: dummyInput('fee', NATIVE),
          feeOutput: zeroOutput('fee'),
        },
        ext({
          extAmount: -(600_000_000n - swapFeeOf(600_000_000n)),
          moorFee: swapFeeOf(600_000_000n),
          token: 1n,
          swapDataHash: 1n,
        }),
      ).input,
  };

  describe('labels and association sets (ADR-0034)', () => {
    const withdrawal = (association?: JoinSplitRequest['association']) =>
      transaction(
        {
          mainInputs: [notes.token700, notes.token300],
          mainOutputs: mainOutputs('w', output('w-change', 400_000_000n, alice.owner(5n))),
          ...noFeeLane,
          association,
        },
        ext({ extAmount: -600_000_000n, token: 1n, recipient: 7n }),
      );

    it('labels a deposit H(label; D, nf_0, s) and proves it', async () => {
      const tx = transaction(
        {
          mainInputs: [dummyInput('a', TOKEN), dummyInput('bb', TOKEN)],
          mainOutputs: mainOutputs('dl', output('dl', 5n, alice.owner(4n))),
          ...noFeeLane,
          depositSecret: 77n,
        },
        ext({ extAmount: 5n, token: 1n }),
      );
      expect(tx.mainLabel).toBe(depositLabel(DOMAIN, tx.nullifiers[0], 77n));
      expect(tx.outputs[0].label).toBe(tx.mainLabel);
      expect(await satisfiesR1cs(circuit, await witness(circuit, tx.input))).toBe(true);
    });

    it("passes the inputs' label on to a send and leaves the check off with root 0", async () => {
      const tx = scenarios.relayedSend();
      expect(tx.mainLabel).toBe(ALICE_LABEL);
      expect(tx.publicSignals[PUBLIC_INPUTS.indexOf('assocRoot')]).toBe(0n);
      expect(await satisfiesR1cs(circuit, await witness(circuit, tx.input))).toBe(true);
    });

    it('proves a withdrawal against a set that holds its label', async () => {
      const set = associationTree(OTHER_LABEL, ALICE_LABEL);
      const tx = withdrawal({ tree: set, mainPosition: 1, feePosition: 0 });
      expect(tx.publicSignals[PUBLIC_INPUTS.indexOf('assocRoot')]).toBe(set.root);
      expect(await satisfiesR1cs(circuit, await witness(circuit, tx.input))).toBe(true);
    });

    it('mixes two different labels, so the merged notes prove against neither set', async () => {
      const other = {
        note: { ...notes.token300.note, rho: 31n, label: OTHER_LABEL },
        diversifier: notes.token300.diversifier,
        position: 0,
      };
      other.position = tree.insert(noteCommitment(DOMAIN, other.note));
      const tx = transaction(
        {
          mainInputs: [notes.token700, other],
          mainOutputs: mainOutputs('mix', output('mix', 1_000_000_000n, alice.owner(5n))),
          ...noFeeLane,
        },
        ext({}),
      );
      expect(tx.mainLabel).toBe(mixLabel(ALICE_LABEL, OTHER_LABEL));
      expect(await satisfiesR1cs(circuit, await witness(circuit, tx.input))).toBe(true);
    });

    it("binds a swap's surplus P to the surplus owner, rho_s and the main label", () => {
      const tx = scenarios.relayedSwapWithChange();
      const rho = outputRho(tx.nullifiers, 5);
      expect(tx.surplusP).toBe(
        noteOwnerCommitment(SURPLUS.owner, rho, noteRcm(SURPLUS.rseed, rho), tx.mainLabel),
      );
      expect(tx.publicSignals[PUBLIC_INPUTS.indexOf('surplusP')]).toBe(tx.surplusP);
    });
  });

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
      mainOutputs: mainOutputs('burn', output('burn', 1_000_000_000n, bob.owner(9n))),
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
    mainOutputs: mainOutputs('p'),
    feeOutput: zeroOutput('fee'),
    publicAmount: 0n,
    publicAsset: TOKEN,
    relayerFee: 0n,
    refund: 0n,
    extDataHash: 1n,
  };
}
