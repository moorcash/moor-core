import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  GENERATED_FILES,
  generateRoundConstants,
  renderCircom,
  renderTypeScript,
} from './constants';
import { writeFormatted } from './write-formatted';

const rows = generateRoundConstants();

const circomPath = fileURLToPath(GENERATED_FILES.circom);
writeFileSync(circomPath, renderCircom(rows));
process.stdout.write(`wrote ${circomPath}\n`);

await writeFormatted(fileURLToPath(GENERATED_FILES.typescript), renderTypeScript(rows));
