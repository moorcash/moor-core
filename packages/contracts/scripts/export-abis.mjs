// Writes src/index.ts with typed ABIs from the Foundry build in out/, and fails if any deployable contract gains a
// state-changing function that is not on the reviewed list below (ADR-0002: no admin, pause or freeze paths; ADR-0046:
// the one upgrade path, upgradeToAndCall, answers only the Governance contract, and initialize runs once, from the
// proxy's constructor, and is disabled on every implementation; ADR-0047: vaults are beacon proxies whose beacon only
// Governance owns, so a vault has no upgrade function of its own).
// Usage: forge build && node scripts/export-abis.mjs [--check]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import prettier from 'prettier';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'src', 'index.ts');
const checkOnly = process.argv.includes('--check');

const upgradeable = ['initialize', 'upgradeToAndCall'];

const contracts = [
  // burnFor answers only the RelayRouter the registry deployed itself, and only burns the stake of the relayer sending
  // through it (ADR-0043 F3).
  {
    name: 'RelayerRegistry',
    mutating: [
      'register',
      'stake',
      'setUrl',
      'requestUnstake',
      'cancelUnstake',
      'withdraw',
      'burnFor',
      ...upgradeable,
    ],
  },
  // RelayRouter only relays a caller's Pool transaction after burning that caller's stake; its receive accepts the
  // native coin only during a relay, as the Pool pays the relayer fee, and forwards it in the same call.
  { name: 'RelayRouter', mutating: ['transact', 'swap', ...upgradeable], receive: true },
  // Pool's only state-changing entry points are the proof-checked transact and swap. A Vault obeys only its Pool
  // (the swap calls included), except sweepFees: anyone may call it, it takes no argument and only sends accrued fees
  // to the fixed fee recipient. Its receive accepts the native coin only from the fixed wrapped native coin, in the
  // native vault, when that vault unwraps a swap's output.
  // A deposit or swap may create the vault of a token that has none, through the VaultFactory (ADR-0047).
  { name: 'Pool', mutating: ['transact', 'swap', ...upgradeable] },
  // VaultFactory holds nothing: createVault deploys a vault whose pool is the caller, so anyone's vault is only theirs.
  { name: 'VaultFactory', mutating: ['createVault'] },
  // SwapAdapter (ADR-0047) swaps only what its caller pays in and pays only the recipient the caller names. Its
  // callbacks pay only the v3 pool it is swapping with and run only for the v4 pool manager; its receive accepts the
  // native coin only from the wrapped native coin and the pool manager.
  // RouteExecutor (ADR-0047) is cloned for one calls hop and dropped: run answers only the SwapAdapter, attempt only the
  // clone itself, and receive takes the native coin a venue pays out, which run wraps and hands back.
  { name: 'RouteExecutor', mutating: ['run', 'attempt'], receive: true },
  {
    name: 'SwapAdapter',
    mutating: ['exactInput', 'uniswapV3SwapCallback', 'unlockCallback', ...upgradeable],
    receive: true,
  },
  {
    name: 'Vault',
    mutating: [
      'depositToken',
      'depositNative',
      'pay',
      'accrueFee',
      'sweepFees',
      'swapOut',
      'prepareSwapCredit',
      'creditSwap',
      'initialize',
    ],
    receive: true,
  },
  // Governance (ADR-0046): anyone may lock and unlock their own tokens, propose with enough locked, vote (with or
  // without a comment) and execute a passed proposal after its timelock; setToken answers the one-time token setter
  // while no token is set and otherwise, like setParameters, only a passed proposal executed by the contract itself.
  {
    name: 'Governance',
    mutating: [
      'setToken',
      'setParameters',
      'lock',
      'unlock',
      'propose',
      'castVote',
      'castVoteWithComment',
      'execute',
    ],
  },
  { name: 'IJoinSplitVerifier', interface: true },
];

function loadAbi(name) {
  const artifact = join(root, 'out', `${name}.sol`, `${name}.json`);
  return JSON.parse(readFileSync(artifact, 'utf8')).abi;
}

const problems = [];
const exports = contracts.map(({ name, mutating, interface: isInterface, receive = false }) => {
  const abi = loadAbi(name);
  if (!isInterface) {
    const changers = abi
      .filter(
        (item) => item.type === 'function' && !['view', 'pure'].includes(item.stateMutability),
      )
      .map((item) => item.name);
    const unexpected = changers.filter((fn) => !mutating.includes(fn));
    if (unexpected.length > 0)
      problems.push(`${name}: unreviewed state-changing functions ${unexpected}`);
    if (abi.some((item) => item.type === 'fallback' || (item.type === 'receive' && !receive))) {
      problems.push(`${name}: has an unreviewed fallback or receive function`);
    }
  }
  const id = `${name[0].toLowerCase()}${name.slice(1)}Abi`;
  return `export const ${id} = ${JSON.stringify(abi)} as const;`;
});

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}

const header = [
  '// Generated by scripts/export-abis.mjs from the Foundry build. Do not edit by hand.',
  '// Experimental. Use at your own risk.',
  '',
].join('\n');
const source = await prettier.format(`${header}\n${exports.join('\n\n')}\n`, {
  ...(await prettier.resolveConfig(target)),
  filepath: target,
});

if (checkOnly) {
  let current = '';
  try {
    current = readFileSync(target, 'utf8');
  } catch {
    // Missing file is reported as out of date below.
  }
  if (current !== source) {
    console.error(
      'src/index.ts is out of date; run `pnpm --filter @moor/contracts run abi:export`.',
    );
    process.exit(1);
  }
  console.warn('ABIs are up to date.');
} else {
  writeFileSync(target, source);
  console.warn(`Wrote ${contracts.length} ABIs to src/index.ts.`);
}
