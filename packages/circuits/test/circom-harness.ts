import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as snarkjs from 'snarkjs';

import { BLS12_381_R } from '../src/index';
import { BUILD_DIR, compileCircuit } from '../scripts/circom';
import type { CompiledCircuit, Optimization } from '../scripts/circom';

export type CircuitInput = Record<string, bigint | bigint[] | bigint[][]>;

/** Compiles a throwaway main component (e.g. `Poseidon2Permutation()`) that includes the given library file. */
export async function compileMain(
  name: string,
  include: string,
  main: string,
  optimization: Optimization = 'O2',
): Promise<CompiledCircuit> {
  const dir = join(BUILD_DIR, 'test', name);
  mkdirSync(join(BUILD_DIR, 'test'), { recursive: true });
  const source = join(BUILD_DIR, 'test', `${name}.circom`);
  writeFileSync(source, `pragma circom 2.2.3;\ninclude "${include}";\ncomponent main ${main};\n`);
  return compileCircuit(source, dir, optimization);
}

type Strings = string | Strings[];

function toStrings(value: bigint | readonly unknown[]): Strings {
  return Array.isArray(value) ? value.map((v) => toStrings(v as bigint)) : String(value);
}

function inputStrings(input: CircuitInput): Record<string, Strings> {
  return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, toStrings(v)]));
}

/** Full witness from the circuit's own wasm witness generator (throws when an `===` assert fails). */
export async function witness(circuit: CompiledCircuit, input: CircuitInput): Promise<bigint[]> {
  const wtns = { type: 'mem' as const };
  await snarkjs.wtns.calculate(inputStrings(input), circuit.wasm, wtns);
  return snarkjs.wtns.exportJson(wtns);
}

/** Witness layout: w[0] = 1, then the main component's outputs, so output i is w[1 + i]. */
export async function outputs(
  circuit: CompiledCircuit,
  input: CircuitInput,
  count: number,
): Promise<bigint[]> {
  return (await witness(circuit, input)).slice(1, 1 + count);
}

const r1csCache = new Map<string, snarkjs.R1csJson>();

export async function constraintCount(circuit: CompiledCircuit): Promise<number> {
  return (await snarkjs.r1cs.info(circuit.r1cs)).nConstraints;
}

/**
 * Indices of the constraints where A.w * B.w != C.w, checked independently of the witness generator. Used on
 * hand-edited witnesses, which the generator's asserts would never produce.
 */
export async function failingConstraints(
  circuit: CompiledCircuit,
  w: readonly bigint[],
): Promise<number[]> {
  let r1cs = r1csCache.get(circuit.r1cs);
  if (!r1cs) {
    r1cs = await snarkjs.r1cs.exportJson(circuit.r1cs);
    r1csCache.set(circuit.r1cs, r1cs);
  }
  const dot = (lc: Record<string, string>) =>
    Object.entries(lc).reduce((acc, [i, c]) => (acc + BigInt(c) * w[Number(i)]!) % BLS12_381_R, 0n);
  return r1cs.constraints.flatMap(([a, b, c], i) =>
    (dot(a) * dot(b) - dot(c)) % BLS12_381_R === 0n ? [] : [i],
  );
}

export async function satisfiesR1cs(
  circuit: CompiledCircuit,
  w: readonly bigint[],
): Promise<boolean> {
  return (await failingConstraints(circuit, w)).length === 0;
}

/** Every signal of the .sym file that is in the witness, by full name. */
function symbolIndices(circuit: CompiledCircuit): Map<string, number> {
  const indices = new Map<string, number>();
  for (const line of readFileSync(circuit.sym, 'utf8').split('\n')) {
    const [, index, , name] = line.trim().split(',');
    if (name !== undefined && Number(index) >= 0) indices.set(name, Number(index));
  }
  return indices;
}

/**
 * Copies a witness of `from` into the layout of `to` by signal name. `from` must keep every signal `to` keeps
 * (compile it with --O0). Lets a test compute a witness with a copy of a circuit that lacks some checks and then
 * evaluate it against the real circuit's R1CS.
 */
export function transplantWitness(
  from: CompiledCircuit,
  w: readonly bigint[],
  to: CompiledCircuit,
): bigint[] {
  const source = symbolIndices(from);
  const target = symbolIndices(to);
  const out = new Array<bigint>(Math.max(...target.values()) + 1);
  out[0] = 1n;
  for (const [name, index] of target) {
    const i = source.get(name);
    if (i === undefined) throw new Error(`${name} is not in the witness of ${from.name}`);
    out[index] = w[i]!;
  }
  return out;
}

/**
 * Witness index of a signal by its full name (e.g. `main.leaf`), from the compiler's .sym file, whose lines are
 * `label,witnessIndex,component,name`. Throws when the optimiser removed the signal from the witness.
 */
export function witnessIndex(circuit: CompiledCircuit, signal: string): number {
  for (const line of readFileSync(circuit.sym, 'utf8').split('\n')) {
    const [, index, , name] = line.trim().split(',');
    if (name === signal) {
      const i = Number(index);
      if (i < 0) throw new Error(`${signal} is not in the witness of ${circuit.name}`);
      return i;
    }
  }
  throw new Error(`${signal} not found in ${circuit.sym}`);
}

/** snarkjs keeps a worker pool per curve; stop it so the test process can exit. */
export async function releaseCurve(): Promise<void> {
  await (await snarkjs.curves.getCurveFromName('bls12381')).terminate();
}
