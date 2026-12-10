/**
 * Extracts the published POSEIDON2_BLS_3_PARAMS constants and the perm_3 KAT from the Poseidon2 reference source files into
 * test/fixtures/poseidon2-bls12-t3-reference.json, so tests compare against the published values without
 * network access. The source files are read as data and pinned by SHA-256; fetch them yourself:
 *
 *   https://raw.githubusercontent.com/reference/poseidon2/055bde3f4782731ba5f5ce5888a440a94327eaf3/plain_implementations/src/poseidon2/poseidon2_instance_bls12.rs
 *   https://raw.githubusercontent.com/reference/poseidon2/055bde3f4782731ba5f5ce5888a440a94327eaf3/plain_implementations/src/poseidon2/poseidon2.rs
 *
 * Usage: pnpm --filter @moor/circuits run extract-poseidon2-reference <poseidon2_instance_bls12.rs> <poseidon2.rs>
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { writeFormatted } from './write-formatted';

export const POSEIDON2_REFERENCE_SOURCES = {
  repository: 'Poseidon2 reference implementation (ePrint 2023/323)',
  commit: '055bde3f4782731ba5f5ce5888a440a94327eaf3',
  instance: {
    path: 'plain_implementations/src/poseidon2/poseidon2_instance_bls12.rs',
    sha256: '648d7fbc7be21aac9fae3e30e79f547081daefbe1cd93930713ee31ea90adfcb',
  },
  kats: {
    path: 'plain_implementations/src/poseidon2/poseidon2.rs',
    sha256: '09e1e033ca02ca9c136510cb4ffc619d4dc869b7cc97b0c3ee06152b1793360c',
  },
} as const;

const HEX = /from_hex\("(0x[0-9a-fA-F]+)"\)/g;

function readPinned(path: string, sha256: string): string {
  const bytes = readFileSync(path);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) {
    throw new Error(`${path}: SHA-256 ${actual} does not match the pinned ${sha256}`);
  }
  return bytes.toString('utf8');
}

function staticRef(source: string, name: string): string[] {
  const start = source.indexOf(`pub static ref ${name}:`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = source.indexOf('pub static ref', start + 1);
  return [...source.slice(start, end < 0 ? undefined : end).matchAll(HEX)].map((m) => m[1]!);
}

function perm3Kat(source: string): string[] {
  const start = source.indexOf('mod poseidon2_tests_bls12');
  const body = source.slice(start, source.indexOf('\nmod ', start + 5));
  const found = new Map<number, string>();
  for (const m of body.matchAll(/perm_3\[(\d)\], from_hex\("(0x[0-9a-fA-F]+)"\)/g)) {
    found.set(Number(m[1]), m[2]!);
  }
  return [0, 1, 2].map((i) => {
    const value = found.get(i);
    if (value === undefined) throw new Error(`perm_3[${i}] not found`);
    return value;
  });
}

async function main(): Promise<void> {
  const [instancePath, katsPath] = process.argv.slice(2);
  if (!instancePath || !katsPath) {
    throw new Error('usage: extract-poseidon2-reference <poseidon2_instance_bls12.rs> <poseidon2.rs>');
  }
  const instance = readPinned(instancePath, POSEIDON2_REFERENCE_SOURCES.instance.sha256);
  const kats = readPinned(katsPath, POSEIDON2_REFERENCE_SOURCES.kats.sha256);

  const flat = staticRef(instance, 'RC3');
  const roundConstants: string[][] = [];
  for (let i = 0; i < flat.length; i += 3) roundConstants.push(flat.slice(i, i + 3));

  const fixture = {
    description:
      'reference POSEIDON2_BLS_3_PARAMS (BLS12-381 Fr, t = 3, alpha = 5, R_F = 8, R_P = 56) and the perm_3 KAT, extracted by scripts/extract-poseidon2-reference.ts',
    sources: POSEIDON2_REFERENCE_SOURCES,
    roundConstants,
    matDiagM1: staticRef(instance, 'MAT_DIAG3_M_1'),
    matInternal: staticRef(instance, 'MAT_INTERNAL3'),
    kat: { input: ['0x0', '0x1', '0x2'], output: perm3Kat(kats) },
  };
  const out = fileURLToPath(
    new URL('../test/fixtures/poseidon2-bls12-t3-reference.json', import.meta.url),
  );
  await writeFormatted(out, JSON.stringify(fixture));
}

await main();
