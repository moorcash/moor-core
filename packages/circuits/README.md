# @moor/circuits

Circom circuits for MOOR (Groth16 on BLS12-381) and the TypeScript reference implementation of the same hash and
Merkle tree, so wallets, the SDK and tests compute exactly what the circuits constrain.

What is here:

| Path                                       | What it is                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `circuits/poseidon2.circom`                | Poseidon2 permutation (t = 3), 2-to-1 compression with a domain tag, fixed-length sponge              |
| `circuits/poseidon2_constants.circom`      | Round constants, generated from the Grain LFSR (do not edit)                                          |
| `circuits/merkle.circom`                   | `MerkleRoot(DEPTH)` and `MerkleInclusion(DEPTH)` with per-level node tags                             |
| `circuits/main/merkle_inclusion_32.circom` | Entry circuit compiled by `build`: depth-32 membership, public `root`                                 |
| `src/`                                     | TypeScript reference: field, permutation, `compress`, `hash` (sponge), `tag`, `IncrementalMerkleTree` |
| `scripts/`                                 | Constants generator (Grain LFSR), reference fixture extractor, circom runner, build                 |
| `test/`                                    | KATs, constants, circuit-vs-TypeScript equality, Merkle accept/reject, constraint counts, Groth16     |

## Build and test

```sh
pnpm --filter @moor/circuits build      # compile circuits/main/* into build/main/ (r1cs + sym + wasm), print constraint counts
pnpm --filter @moor/circuits test       # all tests, about 30 s; the first run adds about 90 s for the test ptau
pnpm --filter @moor/circuits generate-constants   # regenerate both constants files from the Grain LFSR
```

Circom runs from the package root (pnpm, turbo and vitest all start there): its WebAssembly sandbox only sees the
working directory. Build output goes to `build/main/` (the only turbo cache output); test artifacts and the unsafe test keys go
elsewhere under `build/`, so they never enter a cache. git ignores all of `build/`.

## Pinned toolchain

| Tool    | Version                                                     | Why this one                                                                                                                                                                                                                                                                                                                                    |
| ------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| circom  | 2.2.3, through the npm package `circom2` 0.2.23 (exact pin) | A WebAssembly build of circom 2.2.3 (npm `circom2` 0.2.23, antimatter15/circom), not an iden3 release; its R1CS for `MerkleInclusion(32)` is byte-identical to the one from iden3's circom 2.2.3 binary. It supports `--prime bls12381`, needs no native binary and is pinned by the lockfile. Same compiler version as the round-2 benchmarks. |
| snarkjs | 0.7.6 (exact pin)                                           | Groth16 setup, prove and verify on BLS12-381; the version measured in round 2.                                                                                                                                                                                                                                                                  |

Every circuit compiles with `--prime bls12381 --O2`. The constraint counts below depend on `--O2`.

## Hash instance and why

Poseidon2, reference instance `POSEIDON2_BLS_3_PARAMS`: BLS12-381 scalar field
(r = `0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001`), t = 3, alpha = 5, R_F = 8, R_P = 56,
round constants from the Grain LFSR, M_E = circ(2, 1, 1), M_I = [[2,1,1],[1,2,1],[1,1,3]]. Source:
`plain_implementations/src/poseidon2/poseidon2_instance_bls12.rs` in Poseidon2 reference implementation (ePrint 2023/323)
(commit `055bde3f`); paper ePrint 2023/323.

- ADR-0018
  R2 chose Poseidon2 and Groth16 on BLS12-381.
- ADR-0022
  D1 fixes this instance for every MOOR hash, from the P1 design proposal
  (`docs/cryptography/p1-design-proposal.md`,
  T1 and T4). 8/56 is what the round-number rule with the security margin gives for t = 3 on this field.
- gnark's default Poseidon2 instance (t = 2, 6/50, Keccak-derived constants) fails those bounds and must never be
  used. Nothing in this package can produce it.

The constants are not copied in: `scripts/grain.ts` regenerates them with the reference Grain procedure, and the
tests check them against the published values. `test/fixtures/poseidon2-bls12-t3-reference.json` holds the
published constants and the `perm_3` KAT, extracted by `scripts/extract-poseidon2-reference.ts` from the two reference
files pinned by SHA-256 (see that script for the URLs).

### Modes

- **Compression (Merkle nodes):** `compress(tag, l, r) = P([tag, l, r])[1]`, the construction of
  `hash-and-tree.md` 5.2 with the tag in the capacity cell.
- **Sponge (3 or more inputs, and the 1-input empty leaf):** rate 2, output cell 1, capacity starts at
  `tag + n * 2^248`, odd `n` padded with one zero, one permutation per two inputs. Tags are below 2^248 (at most
  31 ASCII bytes) and `n` is at most 63, so each (tag, n) pair gives a distinct capacity below r.
- **Tags:** the ASCII label read as a big-endian integer (`MOOR/v1/node/L00` .. `L31`, `MOOR/v1/empty-leaf`, ...).
  Labels longer than 31 bytes are rejected, never truncated.
- **Tree:** depth 32, `Z_0 = H(empty-leaf; 0)`, `Z_{h+1} = node(h; Z_h, Z_h)`, node at height h + 1 is
  `compress(tag("MOOR/v1/node/L<h>"), left, right)`, bit h of the position set when the running node is the right
  child.
- Off-circuit encoders reject values outside [0, r) instead of reducing them.

## Constraint counts (measured, circom 2.2.3 `--O2`)

| Circuit                   |  R1CS constraints | Notes                                                                               |
| ------------------------- | ----------------: | ----------------------------------------------------------------------------------- |
| `Poseidon2Permutation()`  |               240 | 80 S-boxes x 3; linear layers are free                                              |
| `Poseidon2Compress(tag)`  |               240 | The constant tag saves nothing: M_E mixes it into every cell before the first S-box |
| `Poseidon2Sponge(n, tag)` | 240 x ceil(n / 2) | 240 for n = 1, 2; 480 for n = 3, 4; 720 for n = 5, 6                                |
| `MerkleInclusion(32)`     |             7,744 | 32 x (240 hash + 1 boolean + 1 swap); 1 public input, 65 private inputs             |

The tests assert these numbers, so a change shows up as a failing test.

## Keys are test-only

`test/groth16.test.ts` runs one Groth16 setup, prove and verify of `MerkleInclusion(32)` with an **UNSAFE** powers
of tau: one local contribution with fixed, published entropy and no phase-2 contribution. Anyone can forge proofs
against those keys. They live in `build/unsafe-test-keys/` and must never leave a test. Production keys need a
real multi-party ceremony; none exists yet.

## Open points

- The sponge capacity encoding (`tag + n * 2^248`) and the use of the sponge for the 1-input empty leaf are this
  package's reading of the proposal ("tag and input length in the capacity cell"); ADR-0022 leaves the modes and
  tags unruled. They need confirmation in the design review.
- `MerkleRoot` takes path bits as inputs. A circuit that also outputs a nullifier must derive those bits from the
  same position it hashes (`hash-and-tree.md` 5.4); that binding belongs to the spend circuit, not this template.
- No independent review of the circom templates yet; the tests compare against the TypeScript reference and the
  reference KAT only.
