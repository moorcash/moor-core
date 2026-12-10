/**
 * Renders a Groth16 verifier for BLS12-381 on the EIP-2537 precompiles from a snarkjs verification_key.json.
 * snarkjs only ships BN254 Solidity templates, so this is MOOR's own. The verification key is baked into the
 * bytecode as constants: a new key (the ceremony's) means a new contract, deployed next to the old one.
 */
import { PUBLIC_INPUTS } from '../../src/joinsplit';
import { hex32 } from './paths';

/** BLS12-381 base field modulus p. */
const P =
  0x1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaabn;
const R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;

type G1Json = [string, string, string];
type G2Json = [[string, string], [string, string], [string, string]];

export interface VerificationKeyJson {
  protocol: string;
  curve: string;
  nPublic: number;
  vk_alpha_1: G1Json;
  vk_beta_2: G2Json;
  vk_gamma_2: G2Json;
  vk_delta_2: G2Json;
  IC: G1Json[];
}

export interface VerifierOptions {
  contractName: string;
  /** Marks the contract as built from UNSAFE test keys in its name check, NatSpec and a public constant. */
  unsafeTestKeys: boolean;
  /** Where the key came from, recorded in the NatSpec (a path or ceremony transcript reference). */
  source: string;
}

function fp(value: string): bigint {
  const x = BigInt(value);
  if (x < 0n || x >= P) throw new RangeError(`coordinate ${value} is not in Fp`);
  return x;
}

/** One Fp element in EIP-2537 layout: 64 bytes, the 48-byte big-endian value left-padded, as two 32-byte words. */
function fpWords(value: string): [bigint, bigint] {
  const x = fp(value);
  return [x >> 256n, x & ((1n << 256n) - 1n)];
}

function g1Words(point: G1Json): bigint[] {
  if (point[2] !== '1') throw new RangeError('G1 point must be affine (z = 1)');
  return [...fpWords(point[0]), ...fpWords(point[1])];
}

/** G2 in EIP-2537 order x.c0 | x.c1 | y.c0 | y.c1; snarkjs writes each Fp2 element as [c0, c1]. */
function g2Words(point: G2Json): bigint[] {
  if (point[2][0] !== '1' || point[2][1] !== '0') throw new RangeError('G2 point must be affine');
  return [point[0][0], point[0][1], point[1][0], point[1][1]].flatMap((c) => fpWords(c));
}

function stores(base: string, offset: number, words: readonly bigint[]): string[] {
  return words.map((w, i) => `mstore(add(${base}, ${offset + 32 * i}), ${hex32(w)})`);
}

export function renderVerifier(vk: VerificationKeyJson, options: VerifierOptions): string {
  if (vk.protocol !== 'groth16' || vk.curve !== 'bls12381') {
    throw new Error(`expected a groth16 bls12381 key, got ${vk.protocol} ${vk.curve}`);
  }
  const n = vk.nPublic;
  if (vk.IC.length !== n + 1) throw new Error('IC must have nPublic + 1 points');
  if (n !== PUBLIC_INPUTS.length) {
    throw new Error(
      `IJoinSplitVerifier takes the ${PUBLIC_INPUTS.length} public inputs of JoinSplit(32), the key has ${n}`,
    );
  }
  if (options.unsafeTestKeys !== /UNSAFE/.test(options.contractName)) {
    throw new Error(
      'a verifier from UNSAFE test keys must have UNSAFE in its name, and only such a verifier',
    );
  }

  // Memory layout from `m` (scratch past the free memory pointer):
  //   [0, 160 n)            MSM input: IC[i + 1] | input[i] for i < n
  //   [160 n, 160 n + 256)  IC[0] | MSM result, the G1ADD input
  //   then 4 x 384 bytes    pairing input: (-A, B) | (alpha, beta) | (vk_x, gamma) | (C, delta)
  const msmLen = 160 * n;
  const addIn = msmLen;
  const pairing = addIn + 256;
  const pair = (k: number) => pairing + 384 * k;

  const body: string[] = [];
  vk.IC.slice(1).forEach((point, i) => {
    body.push(...stores('m', 160 * i, g1Words(point)));
    body.push(`mstore(add(m, ${160 * i + 128}), calldataload(add(input, ${32 * i})))`);
  });
  body.push(...stores('m', addIn, g1Words(vk.IC[0]!)));
  body.push(
    `ok := staticcall(gas(), G1_MSM, m, ${msmLen}, add(m, ${addIn + 128}), 128)`,
    `ok := and(ok, staticcall(gas(), G1_ADD, add(m, ${addIn}), 256, add(m, ${pair(2)}), 128))`,
  );
  body.push(
    '// -A: same x, y replaced by p - y (y = 0, the point at infinity, stays 0).',
    `calldatacopy(add(m, ${pair(0)}), proof.offset, 64)`,
    'switch or(yHi, yLo)',
    `case 0 { mstore(add(m, ${pair(0) + 64}), 0) mstore(add(m, ${pair(0) + 96}), 0) }`,
    `default { mstore(add(m, ${pair(0) + 64}), sub(sub(P_HI, yHi), lt(P_LO, yLo))) mstore(add(m, ${pair(0) + 96}), sub(P_LO, yLo)) }`,
    `calldatacopy(add(m, ${pair(0) + 128}), add(proof.offset, 128), 256)`,
  );
  body.push(...stores('m', pair(1), g1Words(vk.vk_alpha_1)));
  body.push(...stores('m', pair(1) + 128, g2Words(vk.vk_beta_2)));
  body.push(...stores('m', pair(2) + 128, g2Words(vk.vk_gamma_2)));
  body.push(`calldatacopy(add(m, ${pair(3)}), add(proof.offset, 384), 128)`);
  body.push(...stores('m', pair(3) + 128, g2Words(vk.vk_delta_2)));
  body.push(
    `ok := and(ok, staticcall(gas(), PAIRING_CHECK, add(m, ${pair(0)}), 1536, 0x00, 0x20))`,
    'ok := and(ok, eq(mload(0x00), 1))',
  );

  const [pHi, pLo] = [P >> 256n, P & ((1n << 256n) - 1n)];
  const warning = options.unsafeTestKeys
    ? [
        '/// @notice UNSAFE TEST KEYS. The verification key below comes from an UNSAFE powers of tau with published entropy',
        '///         and no phase-2 contribution: anyone can forge a proof this contract accepts. For tests and local',
        '///         chains only. Never let it guard value; production needs the key from a real multi-party ceremony.',
      ]
    : [
        '/// @notice Verifies proofs of the circuit whose verification key is baked in below. A different key means a',
        '///         different contract.',
      ];

  return `// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
// Generated by packages/circuits/scripts/contracts/verifier-sol.ts. Do not edit by hand.
// Verification key: ${options.source}
pragma solidity 0.8.28;

import {IJoinSplitVerifier} from "../interfaces/IJoinSplitVerifier.sol";

/// @title Groth16 verifier on BLS12-381 (EIP-2537), ${n} public inputs
${warning.join('\n')}
/// @dev Checks e(-A, B) * e(alpha, beta) * e(vk_x, gamma) * e(C, delta) == 1, vk_x = IC[0] + sum(input[i] IC[i + 1]).
///      The proof is A (G1) | B (G2) | C (G1) in EIP-2537 encoding, 512 bytes: each Fp element is 64 bytes (16 zero
///      bytes, then 48 bytes big-endian), G2 as x.c0 | x.c1 | y.c0 | y.c1. Public inputs must be below r, so no input
///      has two encodings. A's y is checked canonical here because it is negated here; every other proof coordinate
///      goes to the precompiles, which reject non-canonical, off-curve and out-of-subgroup points: the call then fails
///      and the proof is rejected. A failing precompile consumes the gas passed to it; that cost falls on whoever
///      submitted the malformed proof.
contract ${options.contractName} is IJoinSplitVerifier {
    bool public constant UNSAFE_TEST_KEYS = ${options.unsafeTestKeys};
    uint256 public constant PUBLIC_INPUTS = ${n};

    uint256 private constant R = ${hex32(R)};
    uint256 private constant P_HI = ${hex32(pHi)};
    uint256 private constant P_LO = ${hex32(pLo)};
    uint256 private constant G1_ADD = 0x0b;
    uint256 private constant G1_MSM = 0x0c;
    uint256 private constant PAIRING_CHECK = 0x0f;
    uint256 private constant PROOF_LENGTH = 512;

    function verifyProof(bytes calldata proof, uint256[${n}] calldata input) external view returns (bool ok) {
        if (proof.length != PROOF_LENGTH) return false;
        for (uint256 i; i < ${n}; ++i) {
            if (input[i] >= R) return false;
        }
        uint256 yHi;
        uint256 yLo;
        assembly ("memory-safe") {
            yHi := calldataload(add(proof.offset, 64))
            yLo := calldataload(add(proof.offset, 96))
        }
        // A.y must be a canonical Fp element (top 16 bytes zero, value below p) before it is negated.
        if (yHi > P_HI || (yHi == P_HI && yLo >= P_LO)) return false;

        assembly ("memory-safe") {
            let m := mload(0x40)
${body.map((line) => `            ${line}`).join('\n')}
        }
    }
}
`;
}
