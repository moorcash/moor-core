# @moor/circuits

Circom circuits for MOOR (Groth16 on BLS12-381) and the TypeScript reference implementation of the same hash and
Merkle tree, so wallets, the SDK and tests compute exactly what the circuits constrain.

What is here:

| Path                                       | What it is                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `circuits/poseidon2.circom`                | Poseidon2 permutation (t = 3), 2-to-1 compression with a domain tag, fixed-length sponge                              |
| `circuits/poseidon2_constants.circom`      | Round constants, generated from the Grain LFSR (do not edit)                                                          |
| `circuits/merkle.circom`                   | `MerkleRoot(DEPTH)` and `MerkleInclusion(DEPTH)` with per-level node tags                                             |
| `circuits/bits.circom`                     | `Num2Bits(N)`, the bit decomposition behind every range check                                                         |
| `circuits/jubjub.circom`                   | Jubjub complete addition and `SpendAuthKey()`, A = [ask]B with 3-bit windows                                          |
| `circuits/joinsplit.circom`                | `JoinSplit(DEPTH)`: the two-lane join-split (main lane 2 in 2 out, native-coin fee lane 1 in 1 out)                   |
| `circuits/main/joinsplit_32.circom`        | Entry circuit compiled by `build`: `JoinSplit(32)` with its 15 public inputs                                          |
| `circuits/main/merkle_inclusion_32.circom` | Entry circuit compiled by `build`: depth-32 membership, public `root`                                                 |
| `src/`                                     | TypeScript reference: field, permutation, sponge, tree, Jubjub, keys, notes, ExtData hash, join-split witness builder |
| `scripts/`                                 | Constants generator (Grain LFSR), reference fixture extractor, circom runner, build                                 |
| `scripts/contracts/`                       | Generators for `@moor/contracts`: Solidity Poseidon2 and tree constants, the Groth16 verifier, UNSAFE proof fixtures  |
| `test/`                                    | KATs, circuit-vs-TypeScript equality, accept/reject cases checked against the R1CS, constraint counts, Groth16        |

## Build and test

```sh
pnpm --filter @moor/circuits build      # compile circuits/main/* into build/main/ (r1cs + sym + wasm), print constraint counts
pnpm --filter @moor/circuits test       # all tests, about 90 s; the first run adds about 15 min for the two UNSAFE test ptau files (2^13, 2^16)
pnpm --filter @moor/circuits generate-constants   # regenerate both constants files from the Grain LFSR
pnpm --filter @moor/circuits sol:poseidon   # Solidity Poseidon2, tree zero hashes and vectors into packages/contracts
pnpm --filter @moor/circuits sol:fixtures   # UNSAFE: test verifier and real proofs for the contract tests
pnpm --filter @moor/circuits sol:verifier --vk <verification_key.json> --name <ContractName>
```

The `sol:*` scripts write into `packages/contracts` (see its README): the contracts take every constant they share with
the circuits from this package, so there is one source. `sol:fixtures` puts its key at
`build/unsafe-test-keys/joinsplit_32_contracts_unsafe_test.zkey` and its compile at `build/contracts/`.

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

## Join-split: one circuit, two lanes

`JoinSplit(32)` is the one P1 circuit for deposit, send and withdrawal (ADR-0022 D7), with the shape ADR-0023 R1
fixed: every proof carries a **main lane** (inputs 0 and 1, outputs 0 and 1, one private `asset_id`) and a
**native-coin fee lane** (input 2, output 2, asset `fee_asset`) that pays the relayer fee, any refund and the 0.10%
MOOR fee on them (ADR-0022 D8, team ruling F1 of 2026-12-10). Unused slots hold zero-value dummy notes, so a deposit, a self-submitted send and a relayed token
withdrawal all produce the same proof shape and public-input layout.

What the circuit proves, following `p1-design-proposal.md` T2 to T4:

- **Ownership (option c', O4).** One spending key per proof: `A = [ask]B` on Jubjub (252-bit scalar, 3-bit windows,
  complete Edwards addition), `ok = H(MOOR/v1/owner; A.u, A.v, nk)`, and for each input
  `owner_d = H(MOOR/v1/owner-d; ok, d)` with the address's diversifier `d` as a witness.
- **Each input note.** `cm = H(MOOR/v1/note-cm; D, value, asset_id, owner_d, rho, rcm)` (main inputs with the main
  `asset_id`, the fee input with `fee_asset`); membership under `root`, enforced as
  `value * (root - computed_root) == 0`, so only a zero-value input may skip it (a zero-value dummy);
  `nf = H(MOOR/v1/nf; D, nk, rho, position)` with `position` the number the 32 boolean path bits encode (position
  binding, `hash-and-tree.md` 5.4), plus 2^32 when the value is 0, so a dummy's nullifier can never equal a real
  note's; the three nullifiers pairwise distinct.
- **Each output note.** `rho_j = H(MOOR/v1/rho; nf_0, nf_1, nf_fee, j)`, `cm_j` from the output's value, owner and
  `rcm`, exposed as a public input.
- **Values.** Every note value, the relayer fee, the refund and the fee-lane MOOR fee are range-checked to 128 bits
  (ADR-0022 D5). The
  public amount is `+amount` or `r - amount`; a sign bit and a 128-bit magnitude allow nothing else.
- **Balance.** Main lane: `in_0 + in_1 + public_amount = out_0 + out_1`, and
  `public_amount * (public_asset - asset_id) == 0`. Fee lane:
  `in_fee = out_fee + relayer_fee + refund + fee_lane_moor_fee`. Every term is below 2^130 and r > 2^254, so
  neither equation can wrap.
- **ExtData.** `ext_data_hash = keccak256(abi.encode(ExtData)) mod r` (`src/ext-data.ts`) enters as a public
  input with a dummy square, so a submitter cannot swap the recipient, fees, refund, deadline, token or ciphertext
  hashes.

`rcm` is derived off circuit from the note's `rseed` and `rho` (`src/note.ts`, a PRF^expand construction), keys
as in `key-hierarchy.md` 3.1 under ADR-0012 D5 (`deriveAccountKey` gives `sk` from the root `m`, then
`deriveSpendingKey(sk)` gives `ask` and `nk`), `D` and `asset_id` as in `hash-and-tree.md` 5.3. The superseded
`hash-and-tree.md` 5.6 key form survives only as the test helper `deriveSpendingKeyHt56`, to match the Python
vectors. `src/joinsplit.ts` turns notes, the tree
and the amounts into the circuit input; it computes what the circuit computes but checks nothing, so a bad input
reaches the circuit and is rejected there.

### Public inputs, in proof order

|   # | Signal           | Value                                                                          |
| --: | ---------------- | ------------------------------------------------------------------------------ |
|   1 | `root`           | a root from the on-chain root mapping                                          |
|   2 | `nullifier[0]`   | nullifier of main input 0                                                      |
|   3 | `nullifier[1]`   | nullifier of main input 1                                                      |
|   4 | `nullifier[2]`   | nullifier of the fee-lane input                                                |
|   5 | `commitment[0]`  | commitment of main output 0                                                    |
|   6 | `commitment[1]`  | commitment of main output 1                                                    |
|   7 | `commitment[2]`  | commitment of the fee-lane output                                              |
|   8 | `publicAmount`   | main lane, from ExtData: `extAmount - moorFee`, field-encoded (`r - x` for -x) |
|   9 | `publicAsset`    | asset the public amount moves; free when the public amount is 0                |
|  10 | `relayerFee`     | native coin, from ExtData                                                      |
|  11 | `refund`         | native coin, from ExtData                                                      |
|  12 | `feeLaneMoorFee` | native coin, from ExtData, checked by the contract against the fee rule below  |
|  13 | `feeAsset`       | the chain's native-coin `asset_id`, from immutable contract config             |
|  14 | `extDataHash`    | `keccak256(abi.encode(ExtData)) mod r`                                         |
|  15 | `domain`         | `D`, from immutable contract config                                            |

The proposal's 9 inputs (T4) plus the fee lane's nullifier and commitment, the relayer fee, the refund, the fee
lane's MOOR fee and the native asset. `PUBLIC_INPUTS` in `src/joinsplit.ts` holds this order and a test checks it
against the witness.

ExtData, in Solidity struct order (every field static, so `abi.encode` is 12 words of 32 bytes): `address
recipient`, `address relayer` (zero: ANY), `int256 extAmount`, `uint256 relayerFee`, `uint256 refund`,
`uint256 moorFee`, `uint256 feeLaneMoorFee`, `uint256 deadline`, `address token`, `bytes32[3] ciphertextHashes`
(main outputs, then the fee output).

### MOOR fees

Every coin that leaves the pool to a 0x address pays 0.10% of the amount entered E, the fee included (ADR-0019
R1), rounded to the nearest base unit with an exact half rounded up: `fee = (E * 10 + 5,000) / 10,000` (ADR-0025).
Since E contains the fee, a valid fee f satisfies `f = fee(paid out + f)`; `moorFeeOnTop` in `src/ext-data.ts`
gives the smallest such f, and for a few amounts f + 1 is consistent too (the proof binds the one chosen). There
are two fees, never on the same coins:

| Fee              | Paid from                              | E                                                                                        |
| ---------------- | -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `moorFee`        | main lane, its asset, withdrawals only | `abs(extAmount) + moorFee`, plus `relayerFee + refund` when the main lane is native coin |
| `feeLaneMoorFee` | fee lane, native coin                  | `relayerFee + refund + feeLaneMoorFee`; 0 on a native-coin withdrawal (counted above)    |

`feeLaneMoorFeeFor` in `src/ext-data.ts` applies the second row. So a relayed Private Send to a MOOR address pays
nothing on the token it sends (no token leaves the pool) and 0.10% on the native coin that leaves as the relayer
fee. A self-submitted send with no relayer fee pays nothing. Deposits pay nothing on the main lane.

`token` is the vault the public amount moves. It must be zero when the public amount is 0 (a send inside the
pool), so a relayed send never names its asset in calldata (ADR-0022 D8, ADR-0023 R1); when the public amount is
non-zero, zero means the native coin.

## Constraint counts (measured, circom 2.2.3 `--O2`)

| Circuit                   |  R1CS constraints | Notes                                                                               |
| ------------------------- | ----------------: | ----------------------------------------------------------------------------------- |
| `Poseidon2Permutation()`  |               240 | 80 S-boxes x 3; linear layers are free                                              |
| `Poseidon2Compress(tag)`  |               240 | The constant tag saves nothing: M_E mixes it into every cell before the first S-box |
| `Poseidon2Sponge(n, tag)` | 240 x ceil(n / 2) | 240 for n = 1, 2; 480 for n = 3, 4; 720 for n = 5, 6                                |
| `MerkleInclusion(32)`     |             7,744 | 32 x (240 hash + 1 boolean + 1 swap); 1 public input, 65 private inputs             |
| `SpendAuthKey()`          |             1,002 | 252 bit checks + 84 windows x 3 (lookup) + 83 x 6 (complete addition)               |
| `JoinSplit(32)`           |        **33,930** | 15 public inputs, 217 private inputs; breakdown below                               |

`JoinSplit(32)` breakdown:

| Part                                                                                                                                                 |     Count | Constraints |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------: | ----------: |
| `A = [ask]B`                                                                                                                                         |         1 |       1,002 |
| `ok = H(A.u, A.v, nk)`                                                                                                                               |         1 |         480 |
| Input: range 128 + `owner_d` 240 + `cm` 720 + path 7,744 + root gate 1 + dummy flag 2 + `nf` 480                                                     | 3 x 9,315 |      27,945 |
| Output: range 128 + `rho` 480 + `cm` 720                                                                                                             | 3 x 1,328 |       3,984 |
| Nullifiers distinct 3, public amount sign and magnitude 130, asset binding 1, relayer fee, refund and fee-lane MOOR fee ranges 384, ExtData square 1 |           |         519 |
| **Total**                                                                                                                                            |           |  **33,930** |

Against the estimates: the proposal put the one-lane join-split near 21,000 and ADR-0023 R1 put two lanes at about
1.5 times that (about 31,500). The measured 33,930 is 1.6 times 21,000 and **above 2^15 (32,768)**, so proving
keys need a phase-1 file of at least 2^16. Three Merkle paths alone are 23,232. One spending key per proof
(instead of one per input, as the proposal's per-input wording would give) already saves 2 x 1,482 = 2,964.

The tests assert these numbers, so a change shows up as a failing test.

## Keys are test-only

`test/groth16.test.ts` (`MerkleInclusion(32)`, 2^13) and `test/groth16-joinsplit.test.ts` (`JoinSplit(32)`, 2^16)
each run one Groth16 setup, prove and verify with an **UNSAFE** powers of tau (`test/unsafe-ptau.ts`): one local
contribution with fixed, published entropy and no phase-2 contribution. Anyone can forge proofs against those
keys. They live in `build/unsafe-test-keys/` (git-ignored, with all of `build/`) and must never leave a test.
Production keys need a real multi-party ceremony; none exists yet.

## Open points

- The sponge capacity encoding (`tag + n * 2^248`) was confirmed by the team (ADR-0023 R3). The use of the sponge
  for the 1-input empty leaf is this package's reading and still needs the design review.
- `MerkleRoot` takes path bits as inputs. `SpendNote` in `joinsplit.circom` derives the nullifier's position from
  the same bits (`hash-and-tree.md` 5.4); any other circuit that outputs a nullifier must do the same.
- `SpendAuthKey` accepts an `ask` that is a multiple of r_J (A the identity). The design only requires `ask` in
  `[1, r_J)` off circuit, so this is not a deviation; worth a look in the P3 review.
- No independent review of the circom templates yet; the tests compare against the TypeScript reference and the
  reference KAT only.
- Not yet run: Picus or zkFuzz on the new gadgets (proposal Step 1 item 4), a browser prover, cross-checks of the
  join-split against a second implementation (only the off-circuit domain, asset id and key derivation are checked
  against the Python reference of `hash-and-tree.md` 5.7).

## Choices needing team confirmation

Where the design documents leave a detail open, this package took the simplest sound option. Each needs a yes or
a different answer:

1. **One spending key per proof.** All three inputs, dummies included, belong to one `ask` and `nk`; notes of two
   accounts cannot be spent together. Saves 2,964 constraints against one key per input.
2. **Base point B** of `A = [ask]B`: hash-and-increment on SHA-256 of `MOOR/v1/spend-auth-generator`, cofactor
   cleared (`src/jubjub.ts`), so nobody chose it.
3. **Dummy notes.** A zero-value input skips only the Merkle check, in both lanes, and still yields a nullifier
   from the same key, so it needs a fresh random `rho`. That nullifier is taken at `position + 2^32`, a position no
   leaf has. Without the offset, anyone holding `nk` (a full viewing key, for example) could copy a real note's
   `rho` and position into a zero-value dummy and publish its nullifier, burning the note without `ask`.
   `hash-and-tree.md` 5.4 needs a line saying so. Cost: 2 constraints per input. The alternative,
   `nf = H(nf; D, nk, cm, position)`, would change the normative formula. Unused outputs are zero-value notes
   that are appended to the tree like any other.
4. **The fee lane's asset is a public input** (`feeAsset`) supplied by the contract, not a circuit constant, so
   one circuit serves every chain. Its value is `asset_id` of token "address zero" on that chain.
5. **Relayer fee, refund and fee-lane MOOR fee are three public inputs**, each range-checked to 128 bits in the
   circuit. One input holding their sum would save two public inputs (about 9k gas each) and 256 constraints; the
   contract would then pass the sum, since every part is already bound through `extDataHash`.
6. **Public amount encoding.** A private sign bit plus a 128-bit magnitude, so the public amount is `+x` or
   `r - x` with `x < 2^128`; the contract computes it as `extAmount - moorFee`. The MOOR fees and their E are in
   "MOOR fees" above; the fee lane's fee is its own public input rather than part of the public amount, so the
   main lane's balance equation is unchanged.
7. **rho of the three outputs** is `H(MOOR/v1/rho; nf_0, nf_1, nf_fee, j)`, the proposal's form with the fee
   lane's nullifier added (same cost: 4 inputs, 2 permutations).
8. **ExtData layout** as listed above; `refund_token` is dropped because D8 recovers the refund in native coin, and
   there are three ciphertext hashes (one per output). `relayer` stays in the struct and is always zero.
9. **rcm derivation:** `BLAKE2b-512(personal "MOOR_v1_ExpandSd", rseed || 0x05 || rho as 32 bytes LE) mod r`,
   a PRF^expand construction with MOOR's personalisation; the 11-byte diversifier enters `owner_d` as a little-endian
   integer.
10. **Size above 2^15.** 33,930 constraints need a 2^16 phase-1 file. Fitting 2^15 would mean cutting about 1,170,
    for example a 1-permutation `rho` (720) and dropping the in-circuit relayer fee, refund and fee-lane MOOR fee
    ranges in favour of contract checks (384), each a design change.
11. **Key root labels (ADR-0012 D5).** `sk = BLAKE2b-256("MOOR_v1_Acct____", m || chain_family || chain_id ||
account (4 B LE))` and `ask`, `nk` from `PRF("MOOR/v1/kdf/ask" | "MOOR/v1/kdf/nk", sk)` follow
    `key-hierarchy.md` 3.1, but the proposal marks the D5 message text and labels as unreviewed. The signature
    step `m = BLAKE2b-512(personal "MOOR_v1_SigSeed", r || s)` is not implemented here: that personalisation is
    15 bytes and BLAKE2b needs exactly 16, so it needs a corrected label (for example `MOOR_v1_SigSeed_`).
