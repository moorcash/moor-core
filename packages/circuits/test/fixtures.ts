import { readFileSync } from 'node:fs';

interface Poseidon2ReferenceFixture {
  roundConstants: string[][];
  matDiagM1: string[];
  matInternal: string[];
  kat: { input: string[]; output: string[] };
}

const raw = JSON.parse(
  readFileSync(new URL('./fixtures/poseidon2-bls12-t3-reference.json', import.meta.url), 'utf8'),
) as Poseidon2ReferenceFixture;

/** Published reference values (see scripts/extract-poseidon2-reference.ts for provenance), as bigints. */
export const poseidon2Reference = {
  roundConstants: raw.roundConstants.map((row) => row.map(BigInt)),
  matDiagM1: raw.matDiagM1.map(BigInt),
  matInternal: [0, 1, 2].map((i) => raw.matInternal.slice(i * 3, i * 3 + 3).map(BigInt)),
  kat: { input: raw.kat.input.map(BigInt), output: raw.kat.output.map(BigInt) },
};
