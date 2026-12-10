/**
 * Runs the pinned circom compiler (the `circom2` npm package, a WebAssembly build of circom 2.2.3) in-process, so
 * the build needs no native binary and the compiler version is pinned by the lockfile.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

interface CircomRunnerClass {
  new (options: {
    args: string[];
    env: Record<string, string | undefined>;
    preopens: Record<string, string>;
    bindings: Record<string, unknown>;
  }): { execute(wasm: Uint8Array): Promise<unknown> };
}

const require = createRequire(import.meta.url);
const circom2 = require('circom2') as { CircomRunner: CircomRunnerClass; bindings: object };

export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const CIRCUITS_DIR = join(PACKAGE_ROOT, 'circuits');
export const BUILD_DIR = join(PACKAGE_ROOT, 'build');

/**
 * circom's WASI layer sees only the preopened working directory and handles forward slashes only, so compiles run
 * from the package root (pnpm scripts, turbo and vitest all start there) with package-relative paths.
 */
function sandboxPath(path: string): string {
  if (relative(process.cwd(), PACKAGE_ROOT) !== '') {
    throw new Error(`run circom from the package root (${PACKAGE_ROOT}), not ${process.cwd()}`);
  }
  const rel = relative(PACKAGE_ROOT, path);
  if (rel.startsWith('..')) throw new Error(`${path} is outside ${PACKAGE_ROOT}`);
  return rel.split(sep).join('/') || '.';
}

export interface CompiledCircuit {
  name: string;
  r1cs: string;
  sym: string;
  wasm: string;
}

export type Optimization = 'O0' | 'O1' | 'O2';

/**
 * Compiles `source` into `outDir` with the flags every MOOR circuit uses: the BLS12-381 scalar field and --O2, the
 * optimisation level the recorded constraint counts were measured with. Tests may ask for --O0, which keeps every
 * signal in the witness, to read signal values by name.
 */
export async function compileCircuit(
  source: string,
  outDir: string,
  optimization: Optimization = 'O2',
): Promise<CompiledCircuit> {
  // circom2 hangs when its output files already exist, so every compile starts from an empty directory.
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const name = basename(source, '.circom');
  const log: string[] = [];
  // circom prints a summary on every compile; keep it out of build and test output unless the compile fails.
  const writeSync = ((fd: number, data: string | Uint8Array, ...rest: unknown[]) => {
    if (fd === 1 || fd === 2) {
      log.push(typeof data === 'string' ? data : Buffer.from(data).toString());
      return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    }
    return (fs.writeSync as (...args: unknown[]) => number)(fd, data, ...rest);
  }) as typeof fs.writeSync;
  const runner = new circom2.CircomRunner({
    args: [
      sandboxPath(source),
      '--r1cs',
      '--wasm',
      '--sym',
      '--prime',
      'bls12381',
      `--${optimization}`,
      '-l',
      sandboxPath(CIRCUITS_DIR),
      '-o',
      sandboxPath(outDir),
    ],
    env: {},
    preopens: { '.': '.' },
    bindings: { ...circom2.bindings, fs: { ...fs, writeSync } },
  });
  try {
    await runner.execute(fs.readFileSync(require.resolve('circom2/circom.wasm')));
  } catch (error) {
    throw new Error(
      `circom failed on ${source}:
${log.join('')}`,
      { cause: error },
    );
  }
  return {
    name,
    r1cs: join(outDir, `${name}.r1cs`),
    sym: join(outDir, `${name}.sym`),
    wasm: join(outDir, `${name}_js`, `${name}.wasm`),
  };
}
