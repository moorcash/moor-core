import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { PACKAGE_ROOT } from '../circom';

/** The Foundry package these scripts write into: generated Solidity and the fixtures its tests read. */
export const CONTRACTS_ROOT = join(PACKAGE_ROOT, '..', 'contracts');
export const CONTRACTS_SRC = join(CONTRACTS_ROOT, 'src');
export const CONTRACTS_FIXTURES = join(CONTRACTS_ROOT, 'test', 'fixtures');

export const hex32 = (x: bigint): string => `0x${x.toString(16).padStart(64, '0')}`;

/**
 * Writes a generated Solidity file and runs `forge fmt` on it, so `forge fmt --check` passes after regenerating. The
 * path is made absolute first because forge runs from the contracts package, not from the caller's directory.
 */
export function writeSolidity(target: string, source: string): void {
  const path = resolve(target);
  writeFileSync(path, source);
  execFileSync('forge', ['fmt', path], { cwd: CONTRACTS_ROOT, stdio: 'inherit' });
  process.stdout.write(`wrote ${path}\n`);
}
