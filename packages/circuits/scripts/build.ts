/** Compiles every entry circuit in circuits/main into build/main/<name>/ and prints its constraint count. */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import * as snarkjs from 'snarkjs';

import { BUILD_DIR, CIRCUITS_DIR, compileCircuit } from './circom';

const mainDir = join(CIRCUITS_DIR, 'main');
for (const file of readdirSync(mainDir).filter((f) => f.endsWith('.circom'))) {
  const name = file.replace(/\.circom$/, '');
  const compiled = await compileCircuit(join(mainDir, file), join(BUILD_DIR, 'main', name));
  const info = await snarkjs.r1cs.info(compiled.r1cs);
  process.stdout.write(
    `${name}: ${info.nConstraints} constraints, ${info.nPubInputs} public inputs, ${info.nPrvInputs} private inputs\n`,
  );
}

// snarkjs keeps a worker pool for the curve once it has been touched; stop it so the process can exit.
await (await snarkjs.curves.getCurveFromName('bls12381')).terminate();
