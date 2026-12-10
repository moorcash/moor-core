/**
 * Writes a Groth16 BLS12-381 verifier contract from a snarkjs verification_key.json, into contracts/src/verifiers/.
 *
 *   pnpm --filter @moor/circuits sol:verifier --vk <verification_key.json> --name <ContractName> [--unsafe-test-keys]
 *
 * This is how the ceremony's key drops in: export its verification key with snarkjs and run this with a name
 * without UNSAFE. `sol:fixtures` uses the same renderer for the UNSAFE test verifier.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import { PACKAGE_ROOT } from '../circom';
import { CONTRACTS_SRC, writeSolidity } from './paths';
import { renderVerifier } from './verifier-sol';
import type { VerificationKeyJson } from './verifier-sol';

const { values } = parseArgs({
  // pnpm forwards a literal `--` separator; drop it.
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    vk: { type: 'string' },
    name: { type: 'string' },
    'unsafe-test-keys': { type: 'boolean', default: false },
  },
});
if (!values.vk || !values.name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(values.name)) {
  throw new Error('usage: --vk <verification_key.json> --name <ContractName> [--unsafe-test-keys]');
}

const vk = JSON.parse(readFileSync(values.vk, 'utf8')) as VerificationKeyJson;
writeSolidity(
  join(CONTRACTS_SRC, 'verifiers', `${values.name}.sol`),
  renderVerifier(vk, {
    contractName: values.name,
    unsafeTestKeys: values['unsafe-test-keys'],
    source: relative(join(PACKAGE_ROOT, '..', '..'), values.vk)
      .split('\\')
      .join('/'),
  }),
);
