import { writeFileSync } from 'node:fs';

import * as prettier from 'prettier';

/** Writes a generated file the way the repo's Prettier check expects it, so regenerating never breaks CI. */
export async function writeFormatted(path: string, text: string): Promise<void> {
  const options = await prettier.resolveConfig(path);
  writeFileSync(path, await prettier.format(text, { ...options, filepath: path }));
  process.stdout.write(`wrote ${path}\n`);
}
