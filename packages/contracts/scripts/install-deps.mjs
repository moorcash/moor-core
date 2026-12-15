// Installs the Solidity dependencies at pinned commits into lib/ without git submodules. lib/ is gitignored; CI runs
// this too. A tag can be moved, a commit cannot, so each pin is the commit its tag pointed to when it was recorded.
// An existing lib/<name> is reused only if its stamp names the same commit; anything else is reinstalled.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEPENDENCIES = [
  {
    name: 'forge-std',
    repo: 'foundry-rs/forge-std',
    tag: 'v1.17.0',
    commit: 'f3dae6e6ee381f25eb6a246f7da9b85c91a68219',
    probe: join('src', 'Test.sol'),
  },
  // The upgradeable contracts import the plain ones (ERC1967Proxy, ERC1967Utils), so both are pinned at one release.
  {
    name: 'openzeppelin-contracts',
    repo: 'OpenZeppelin/openzeppelin-contracts',
    tag: 'v5.7.0',
    commit: 'cab19933c33c2ad1d4c7a84864a3601dddfd16f3',
    probe: join('contracts', 'proxy', 'ERC1967', 'ERC1967Proxy.sol'),
  },
  {
    name: 'openzeppelin-contracts-upgradeable',
    repo: 'OpenZeppelin/openzeppelin-contracts-upgradeable',
    tag: 'v5.7.0',
    commit: '14f52c54d3a1eefbda3d4071efba24d3c1e07e8a',
    probe: join('contracts', 'proxy', 'utils', 'UUPSUpgradeable.sol'),
  },
];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function readStamp(stamp) {
  try {
    return readFileSync(stamp, 'utf8').trim();
  } catch {
    return null;
  }
}

for (const dep of DEPENDENCIES) {
  const target = join(root, 'lib', dep.name);
  const stamp = join(target, '.moor-pinned-commit');
  // Read the stamp directly instead of checking for it first, so there is no gap between the check and the read.
  const installed = readStamp(stamp);

  if (installed === dep.commit && existsSync(join(target, dep.probe))) {
    console.warn(`${dep.name} ${dep.tag} (${dep.commit}) already present in lib/; skipping.`);
    continue;
  }
  if (installed !== null) {
    console.warn(`lib/${dep.name} is not the pinned commit (found ${installed}); reinstalling.`);
  }
  // force: a missing directory is fine, so there is no existence check to race against.
  rmSync(target, { recursive: true, force: true });
  execFileSync('forge', ['install', `${dep.repo}@${dep.commit}`, '--no-git'], {
    cwd: root,
    stdio: 'inherit',
  });
  writeFileSync(stamp, `${dep.commit}\n`);
}
