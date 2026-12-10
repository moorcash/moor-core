/**
 * MOOR trusted-setup ceremony, one command per step. See the "Trusted setup ceremony" section of the package README
 * for the full sequence and who runs what.
 *
 *   pnpm --filter @moor/circuits ceremony <command> [--option value ...]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import {
  beaconAnnounce,
  contribute,
  phase1Accept,
  phase1Beacon,
  phase1Import,
  phase1New,
  phase1Prepare,
  phase2Accept,
  phase2Beacon,
  phase2Finalize,
  phase2New,
} from './ceremony';
import type { Receipt } from './ceremony';
import { releaseCurve } from './snarkjs-api';
import { checkVerifier, writeVerifier } from './verifier';
import { verifyAll } from './verify-all';

const USAGE = `commands:
  coordinator, phase 1
    p1-new          --dir D --label L --power N [--dry-run]
    p1-import       --dir D --label L --ptau F --blake2b H --origin TEXT
    p1-accept       --dir D --file F --contributor-id ID [--receipt F.receipt.json] [--attestation URL]
    beacon-announce --dir D [--circuit C] --source drand-quicknet --round R --iterations-exp E [--min-lead-minutes M]
    p1-beacon       --dir D --randomness HEX --signature HEX
    p1-prepare      --dir D
  coordinator, phase 2 (per circuit)
    p2-new          --dir D --circuit circuits/main/<name>.circom
    p2-accept       --dir D --circuit C --file F --contributor-id ID [--receipt F.receipt.json] [--attestation URL]
    p2-beacon       --dir D --circuit C --randomness HEX --signature HEX
    p2-finalize     --dir D --circuit C
    verifier        --dir D --circuit C --name ContractName
    check-verifier  --dir D --circuit C --input input.json [--scratch DIR]
  contributor
    contribute      --in F --out G --name "Your name"
  anyone
    verify-all      --dir D [--recompile]`;

const [command, ...rest] = process.argv.slice(2).filter((arg) => arg !== '--');
const { values: o } = parseArgs({
  args: rest,
  options: {
    dir: { type: 'string' },
    label: { type: 'string' },
    power: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    ptau: { type: 'string' },
    blake2b: { type: 'string' },
    origin: { type: 'string' },
    in: { type: 'string' },
    out: { type: 'string' },
    name: { type: 'string' },
    file: { type: 'string' },
    'contributor-id': { type: 'string' },
    receipt: { type: 'string' },
    attestation: { type: 'string' },
    circuit: { type: 'string' },
    source: { type: 'string' },
    round: { type: 'string' },
    'iterations-exp': { type: 'string' },
    'min-lead-minutes': { type: 'string', default: '60' },
    randomness: { type: 'string' },
    signature: { type: 'string' },
    input: { type: 'string' },
    scratch: { type: 'string' },
    recompile: { type: 'boolean', default: false },
  },
});

function need(key: keyof typeof o): string {
  const value = o[key];
  if (typeof value !== 'string' || value === '')
    throw new Error(`${command} needs --${key}\n\n${USAGE}`);
  return value;
}

const readReceipt = (): Receipt | undefined =>
  o.receipt ? (JSON.parse(readFileSync(o.receipt, 'utf8')) as Receipt) : undefined;

const say = (line: string) => process.stdout.write(`${line}\n`);

try {
  switch (command) {
    case 'p1-new':
      await phase1New(need('dir'), {
        label: need('label'),
        power: Number(need('power')),
        dryRun: o['dry-run'],
      });
      say(
        `phase 1 started at power ${o.power}; send ${need('dir')}/phase1/pot_0000.ptau to the first contributor`,
      );
      break;
    case 'p1-import':
      await phase1Import(need('dir'), {
        label: need('label'),
        ptau: need('ptau'),
        blake2b512: need('blake2b'),
        origin: need('origin'),
      });
      say('imported and verified');
      break;
    case 'contribute': {
      const receipt = await contribute(need('in'), need('out'), need('name'));
      say(
        `contribution hash (publish this yourself, signed, before you send the file back):\n${receipt.contributionHash}`,
      );
      say(`receipt: ${need('out')}.receipt.json`);
      break;
    }
    case 'p1-accept':
      say(
        `accepted ${await phase1Accept(need('dir'), { file: need('file'), contributorId: need('contributor-id'), attestation: o.attestation, receipt: readReceipt() })}`,
      );
      break;
    case 'beacon-announce': {
      const a = beaconAnnounce(need('dir'), {
        circuit: o.circuit,
        source: need('source'),
        round: o.round ? Number(o.round) : undefined,
        iterationsExp: Number(need('iterations-exp')),
        minLeadMinutes: Number(o['min-lead-minutes']),
      });
      say(
        `announced: ${a.source}${a.round ? ` round ${a.round}` : ''}, out at ${a.emitsAt}. Publish this before that time.`,
      );
      break;
    }
    case 'p1-beacon':
      say(
        `beacon applied: ${await phase1Beacon(need('dir'), { randomness: o.randomness, signature: o.signature })}`,
      );
      break;
    case 'p1-prepare':
      await phase1Prepare(need('dir'));
      say('phase 1 is final: phase1/pot_final.ptau');
      break;
    case 'p2-new': {
      const name = await phase2New(need('dir'), need('circuit'));
      say(
        `phase 2 for ${name} started; send phase2/${name}/${name}_0000.zkey to the first contributor`,
      );
      break;
    }
    case 'p2-accept':
      say(
        `accepted ${await phase2Accept(need('dir'), need('circuit'), { file: need('file'), contributorId: need('contributor-id'), attestation: o.attestation, receipt: readReceipt() })}`,
      );
      break;
    case 'p2-beacon':
      say(
        `beacon applied: ${await phase2Beacon(need('dir'), need('circuit'), { randomness: o.randomness, signature: o.signature })}`,
      );
      break;
    case 'p2-finalize':
      await phase2Finalize(need('dir'), need('circuit'));
      say(`final key verified; verification key at phase2/${o.circuit}/verification_key.json`);
      break;
    case 'verifier':
      say(`wrote ${await writeVerifier(need('dir'), need('circuit'), need('name'))}`);
      break;
    case 'check-verifier': {
      const input = JSON.parse(readFileSync(need('input'), 'utf8')) as Record<string, unknown>;
      await checkVerifier(
        need('dir'),
        need('circuit'),
        input,
        o.scratch ?? join(need('dir'), 'phase2', need('circuit'), 'forge-check'),
      );
      break;
    }
    case 'verify-all': {
      const results = await verifyAll(need('dir'), { recompile: o.recompile });
      if (results.some((r) => !r.ok)) process.exitCode = 1;
      break;
    }
    default:
      say(USAGE);
      process.exitCode = command ? 1 : 0;
  }
} finally {
  await releaseCurve();
}
