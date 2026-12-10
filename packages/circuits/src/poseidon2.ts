import { BLS12_381_R, assertFieldElement, pow5 } from './field';
import {
  POSEIDON2_T3_INTERNAL_DIAG_MINUS_ONE,
  POSEIDON2_T3_ROUND_CONSTANTS,
} from './poseidon2-constants';

const R = BLS12_381_R;
const ROUNDS_FULL = 8;
const ROUNDS_PARTIAL = 56;
const HALF_FULL = ROUNDS_FULL / 2;

type State = [bigint, bigint, bigint];

/** M_E = circ(2, 1, 1): each cell plus the sum of all cells. */
function externalLayer(s: State): void {
  const sum = s[0] + s[1] + s[2];
  s[0] = (s[0] + sum) % R;
  s[1] = (s[1] + sum) % R;
  s[2] = (s[2] + sum) % R;
}

/** M_I = J + diag(d), with d = diag(M_I) - 1 = (1, 1, 2) for this instance. */
function internalLayer(s: State): void {
  const sum = s[0] + s[1] + s[2];
  const d = POSEIDON2_T3_INTERNAL_DIAG_MINUS_ONE;
  s[0] = (s[0] * d[0]! + sum) % R;
  s[1] = (s[1] * d[1]! + sum) % R;
  s[2] = (s[2] * d[2]! + sum) % R;
}

function fullRound(s: State, rc: readonly bigint[]): void {
  for (let i = 0; i < 3; i++) s[i] = pow5(s[i]! + rc[i]!);
  externalLayer(s);
}

/**
 * The Poseidon2 permutation of the reference POSEIDON2_BLS_3_PARAMS, in the reference order: M_E first, then 4 full
 * rounds, 56 partial rounds (S-box on cell 0 only, M_I) and 4 full rounds.
 */
export function poseidon2Permutation(input: readonly bigint[]): bigint[] {
  if (input.length !== 3) throw new RangeError('Poseidon2 state must have exactly 3 cells');
  const s = input.map((x, i) => assertFieldElement(x, `state[${i}]`)) as State;
  const rc = POSEIDON2_T3_ROUND_CONSTANTS;

  externalLayer(s);
  for (let r = 0; r < HALF_FULL; r++) fullRound(s, rc[r]!);
  for (let r = HALF_FULL; r < HALF_FULL + ROUNDS_PARTIAL; r++) {
    s[0] = pow5(s[0] + rc[r]![0]!);
    internalLayer(s);
  }
  for (let r = HALF_FULL + ROUNDS_PARTIAL; r < ROUNDS_FULL + ROUNDS_PARTIAL; r++) {
    fullRound(s, rc[r]!);
  }
  return s;
}
