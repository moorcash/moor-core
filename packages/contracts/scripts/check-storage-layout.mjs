// Guards the storage of the upgradeable contracts (ADR-0046). Every field lives in an ERC-7201 namespace struct; the
// compiler's layout of test/layout/StorageLayoutProbe.sol lists each struct's fields with their slots, offsets and
// types, and storage-layout.json records the layout deployed proxies hold. A new implementation may only append
// fields at the end of a namespace: a field moved, retyped, renamed or removed fails here, as does any state variable
// declared outside a namespace or a change inside a nested struct.
// Usage: node scripts/check-storage-layout.mjs [--write]   (--write records an append-only change)
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const snapshotPath = join(root, 'storage-layout.json');
const write = process.argv.includes('--write');

const NAMESPACES = {
  governed: 'moor.storage.Governed',
  pool: 'moor.storage.Pool',
  vault: 'moor.storage.Vault',
  registry: 'moor.storage.RelayerRegistry',
  router: 'moor.storage.RelayRouter',
  swapAdapter: 'moor.storage.SwapAdapter',
};
const UPGRADEABLE = ['Pool', 'Vault', 'RelayerRegistry', 'RelayRouter', 'SwapAdapter'];

function inspect(contract) {
  const out = execFileSync('forge', ['inspect', contract, 'storageLayout', '--json'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

// A type without AST ids, with every nested struct spelled out, so two compilations compare equal.
function describe(types, id) {
  const t = types[id];
  if (t.encoding === 'mapping')
    return `mapping(${describe(types, t.key)} => ${describe(types, t.value)})`;
  if (t.members) {
    const fields = t.members.map(
      (m) => `${m.label}:${describe(types, m.type)}@${m.slot}+${m.offset}`,
    );
    return `struct{${fields.join(',')}}`;
  }
  if (t.base) return `${describe(types, t.base)}${t.label.slice(t.label.lastIndexOf('['))}`;
  return t.label;
}

function currentLayout() {
  const probe = inspect('StorageLayoutProbe');
  const namespaces = {};
  for (const entry of probe.storage) {
    const id = NAMESPACES[entry.label];
    if (!id)
      throw new Error(`StorageLayoutProbe declares ${entry.label}, which has no namespace id here`);
    namespaces[id] = probe.types[entry.type].members.map((m) => ({
      label: m.label,
      slot: m.slot,
      offset: m.offset,
      type: describe(probe.types, m.type),
    }));
  }
  return namespaces;
}

const problems = [];
for (const contract of UPGRADEABLE) {
  const { storage } = inspect(contract);
  if (storage.length > 0) {
    problems.push(
      `${contract}: state outside a namespace: ${storage.map((s) => s.label).join(', ')}`,
    );
  }
}

const current = currentLayout();
let recorded = {};
try {
  recorded = JSON.parse(readFileSync(snapshotPath, 'utf8')).namespaces;
} catch {
  problems.push('storage-layout.json is missing; run with --write to record the first layout.');
}

let appended = false;
for (const [id, fields] of Object.entries(recorded)) {
  const now = current[id];
  if (!now) {
    problems.push(`${id}: namespace removed`);
    continue;
  }
  fields.forEach((field, i) => {
    const same = now[i] && JSON.stringify(now[i]) === JSON.stringify(field);
    if (!same) problems.push(`${id}: field ${i} (${field.label}) changed or moved`);
  });
  if (now.length > fields.length) appended = true;
}
for (const id of Object.keys(current)) if (!(id in recorded)) appended = true;

if (problems.length > 0 && !(write && Object.keys(recorded).length === 0)) {
  console.error(problems.join('\n'));
  process.exit(1);
}

if (write) {
  writeFileSync(snapshotPath, `${JSON.stringify({ namespaces: current }, null, 2)}\n`);
  console.warn('Recorded storage-layout.json.');
} else if (appended) {
  console.error('Fields were appended; run with --write to record them.');
  process.exit(1);
} else {
  console.warn('Storage layout matches storage-layout.json.');
}
