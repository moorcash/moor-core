// Installs forge-std at a pinned commit into lib/ without git submodules. lib/ is gitignored; CI runs this too.
// A tag can be moved, a commit cannot, so the pin is the commit the v1.17.0 tag pointed to when it was recorded.
// An existing lib/forge-std is reused only if its stamp names the same commit; anything else is reinstalled.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FORGE_STD = { tag: 'v1.17.0', commit: 'f3dae6e6ee381f25eb6a246f7da9b85c91a68219' };

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'lib', 'forge-std');
const stamp = join(target, '.moor-pinned-commit');

function readStamp() {
  try {
    return readFileSync(stamp, 'utf8').trim();
  } catch {
    return null;
  }
}

// Read the stamp directly instead of checking for it first, so there is no gap between the check and the read.
const installed = readStamp();

if (installed === FORGE_STD.commit && existsSync(join(target, 'src', 'Test.sol'))) {
  console.warn(
    `forge-std ${FORGE_STD.tag} (${FORGE_STD.commit}) already present in lib/; skipping.`,
  );
} else {
  if (installed !== null) {
    console.warn(`lib/forge-std is not the pinned commit (found ${installed}); reinstalling.`);
  }
  // force: a missing directory is fine, so there is no existence check to race against.
  rmSync(target, { recursive: true, force: true });
  execFileSync('forge', ['install', `foundry-rs/forge-std@${FORGE_STD.commit}`, '--no-git'], {
    cwd: root,
    stdio: 'inherit',
  });
  writeFileSync(stamp, `${FORGE_STD.commit}\n`);
}
