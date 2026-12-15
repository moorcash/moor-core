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
| `circuits/joinsplit.circom`                | `JoinSplit(DEPTH)`: the two-lane join-split (two-asset main lane 2 in 4 out, native-coin fee lane 1 in 1 out)         |
| `circuits/main/joinsplit_32.circom`        | Entry circuit compiled by `build`: `JoinSplit(32, 24)` with its 20 public inputs                                      |
| `circuits/main/merkle_inclusion_32.circom` | Entry circuit compiled by `build`: depth-32 membership, public `root`                                                 |
| `src/`                                     | TypeScript reference: field, permutation, sponge, tree, Jubjub, keys, notes, ExtData hash, join-split witness builder |
| `scripts/`                                 | Constants generator (Grain LFSR), reference fixture extractor, circom runner, build                                 |
| `scripts/contracts/`                       | Generators for `@moor/contracts`: Solidity Poseidon2 and tree constants, the Groth16 verifier, UNSAFE proof fixtures  |
| `scripts/ceremony/`                        | Trusted setup ceremony: phase 1, phase 2 per circuit, beacons, transcript, verify-all, dry run (see below)            |
| `test/`                                    | KATs, circuit-vs-TypeScript equality, accept/reject cases checked against the R1CS, constraint counts, Groth16        |

## Build and test

```sh
pnpm --filter @moor/circuits build      # compile circuits/main/* into build/main/ (r1cs + sym + wasm), print constraint counts
pnpm --filter @moor/circuits test       # all tests, about 90 s; the first run adds about 15 min for the two UNSAFE test ptau files (2^13, 2^16)
pnpm --filter @moor/circuits generate-constants   # regenerate both constants files from the Grain LFSR
pnpm --filter @moor/circuits sol:poseidon   # Solidity Poseidon2, tree zero hashes and vectors into packages/contracts
pnpm --filter @moor/circuits sol:fixtures   # UNSAFE: test verifier and real proofs for the contract tests
pnpm --filter @moor/circuits sol:verifier --vk <verification_key.json> --name <ContractName>
pnpm --filter @moor/circuits ceremony <command>   # trusted setup steps; see "Trusted setup ceremony"
pnpm --filter @moor/circuits ceremony:dry-run   # UNSAFE local rehearsal of the whole ceremony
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

`JoinSplit(32)` is the one circuit for deposit, send, withdrawal and Private Swap (ADR-0022 D7, ADR-0023 R1, as
changed before the ceremony by ADR-0030 P1 to P3; design in `p2-private-swap-proposal.md` 5.1). Every proof carries a
**main lane** (inputs 0 and 1 in the private input asset `asset_id`; outputs 0 to 3, each in `asset_id` or, by a
private selector bit, in the private output asset `asset_out`) and a **native-coin fee lane** (input 2, output 4,
asset `fee_asset`) that pays the relayer fee and any refund, with no MOOR fee on them (ADR-0022 D8, ADR-0033 F1). Unused slots hold zero-value dummy notes, so a deposit, a self-submitted send, a relayed token
withdrawal and a swap all produce the same proof shape and public-input layout. Deposit, send and withdrawal set
`publicAmountOut = 0`, which forces every output-asset note to value 0, so they are the same transactions as before
the swap change.

What the circuit proves, following `p1-design-proposal.md` T2 to T4 and ADR-0030:

- **Ownership (option c', O4).** One spending key per proof: `A = [ask]B` on Jubjub (252-bit scalar, 3-bit windows,
  complete Edwards addition), `ok = H(MOOR/v1/owner; A.u, A.v, nk)`, and for each input
  `owner_d = H(MOOR/v1/owner-d; ok, d)` with the address's diversifier `d` as a witness.
- **Note commitment (ADR-0030 P2), every note.** `P = H(MOOR/v1/note-owner; owner_d, rho, rcm)` (`Sponge3`), then
  `cm = H(MOOR/v1/note-cm; D, value, asset_id, P)` (`Sponge4`). It replaces the flat
  `H(MOOR/v1/note-cm; D, value, asset_id, owner_d, rho, rcm)` (`Sponge6`); the input count in the sponge capacity
  keeps the two apart even with the same tag. A contract that knows only `P` can finish a note whose value it learns
  after the proof (the swap surplus note, `noteCommitmentFromOwner` in `src/note.ts`) without learning `owner_d`.
  The label `MOOR/v1/note-owner` is **provisional**: ADR-0030 names the tag `note-owner`, and `hash-and-tree.md` 5.2
  does not list it yet.
- **Each input note.** `cm` as above (main inputs with `asset_id`, the fee input with `fee_asset`); membership under
  `root`, enforced as `value * (root - computed_root) == 0`, so only a zero-value input may skip it (a dummy
  input); `nf = H(MOOR/v1/nf; D, nk, rho, position)` with `position` the number the 32 boolean path bits
  encode (position binding, `hash-and-tree.md` 5.4), plus 2^32 when the value is 0, so a dummy's nullifier can never
  equal a real note's; the three nullifiers pairwise distinct.
- **Each output note.** `rho_j = H(MOOR/v1/rho; nf_0, nf_1, nf_fee, j)` for j = 0 to 4, `cm_j` from the output's
  value, asset, owner and `rcm`, exposed as a public input. Main output j has asset
  `asset_id + s_j * (asset_out - asset_id)` with `s_j * (s_j - 1) == 0`.
- **Values.** Every note value, the relayer fee, the refund and `publicAmountOut` are
  range-checked to 128 bits (ADR-0022 D5). The public amount is `+amount` or `r - amount`; a sign bit and a 128-bit
  magnitude allow nothing else.
- **Balance.** Input asset: `in_0 + in_1 + public_amount = sum_j (1 - s_j) out_j` and
  `public_amount * (public_asset - asset_id) == 0`. Output asset: `publicAmountOut = sum_j s_j out_j` and
  `publicAmountOut * (publicAssetOut - asset_out) == 0`. Fee lane: `in_fee = out_fee + relayer_fee + refund +
fee_lane_moor_fee`. Every term is below 2^131 and r > 2^254, so no equation can wrap.
- **ExtData.** `ext_data_hash = keccak256(abi.encode(ExtData)) mod r` (`src/ext-data.ts`) enters as a public
  input with a dummy square, so a submitter cannot swap the recipient, fees, refund, deadline, token, ciphertext
  hashes or swap data.

`rcm` is derived off circuit from the note's `rseed` and `rho` (`src/note.ts`, a PRF^expand construction), keys
as in `key-hierarchy.md` 3.1 under ADR-0012 D5 (`deriveAccountKey` gives `sk` from the root `m`, then
`deriveSpendingKey(sk)` gives `ask` and `nk`), `D` and `asset_id` as in `hash-and-tree.md` 5.3. The superseded
`hash-and-tree.md` 5.6 key form survives only as the test helper `deriveSpendingKeyHt56`, to match the Python
vectors. `src/joinsplit.ts` turns notes, the tree and the amounts into the circuit input (a main output marked
`asset: 'out'` gets `s_j = 1`); it computes what the circuit computes but checks nothing, so a bad input reaches
the circuit and is rejected there.

What the circuit does not do: it does not check that `asset_out` differs from `asset_id`, compute the swap fee, or
bind the swap's path, `minOut` or surplus note. On a swap the contract sets `publicAmountOut = minOut` and
`publicAssetOut` to the output token's id and binds the rest through `swapDataHash` in ExtData (ADR-0030 P5), none
of which is built yet.

### Public inputs, in proof order

The order is **frozen** with the circuit by ADR-0038 (moor-core `621b3ae`); changing it means a new ADR and a new
phase-2 ceremony. The `.circom` comment that still calls it provisional is left as it is, since the frozen source
hashes include it.

|   # | Signal            | Value                                                                            |
| --: | ----------------- | -------------------------------------------------------------------------------- |
|   1 | `root`            | a root from the on-chain root mapping                                            |
|   2 | `nullifier[0]`    | nullifier of main input 0                                                        |
|   3 | `nullifier[1]`    | nullifier of main input 1                                                        |
|   4 | `nullifier[2]`    | nullifier of the fee-lane input                                                  |
|   5 | `commitment[0]`   | commitment of main output 0                                                      |
|   6 | `commitment[1]`   | commitment of main output 1                                                      |
|   7 | `commitment[2]`   | commitment of main output 2                                                      |
|   8 | `commitment[3]`   | commitment of main output 3                                                      |
|   9 | `commitment[4]`   | commitment of the fee-lane output                                                |
|  10 | `publicAmount`    | input asset, from ExtData: `extAmount - moorFee`, field-encoded (`r - x` for -x) |
|  11 | `publicAsset`     | asset the public amount moves; free when the public amount is 0                  |
|  12 | `publicAmountOut` | output asset: a swap's `minOut`, 0 for deposit, send and withdrawal              |
|  13 | `publicAssetOut`  | asset of `publicAmountOut`; free when it is 0                                    |
|  14 | `relayerFee`      | native coin, from ExtData                                                        |
|  15 | `refund`          | native coin, from ExtData                                                        |
|  16 | `feeAsset`        | the chain's native-coin `asset_id`, from immutable contract config               |
|  17 | `extDataHash`     | `keccak256(abi.encode(ExtData)) mod r`                                           |
|  18 | `domain`          | `D`, from immutable contract config                                              |
|  19 | `assocRoot`       | root of the association set the user proves against; 0 for no proof              |
|  20 | `surplusP`        | P of a swap's surplus note, bound in the circuit; free (0) outside a swap        |

The proposal's 9 inputs (T4) plus the fee lane's nullifier and commitment, the relayer fee, the refund, the fee
lane's MOOR fee and the native asset (15), plus two main-output commitments, `publicAmountOut` and `publicAssetOut`
(ADR-0030), less the fee lane's MOOR fee (ADR-0033 F1), plus `assocRoot` and `surplusP` (ADR-0034). `PUBLIC_INPUTS`
in `src/joinsplit.ts` holds this order and a test checks it against the witness.

### Labels and association sets (ADR-0034)

Each note carries one label inside `P = H(note-owner; owner, rho, rcm, label)`. A deposit (two zero-value main
inputs, positive public amount) labels its main outputs `H(MOOR/v1/label; D, nf_0, s)`, where `s` is the
depositor's secret, so nobody can recompute the label from public data. Other transactions give their main outputs
the label of their real main inputs; two different labels, or a deposit next to a real input, give
`H(MOOR/v1/label-mix; a, b)`, which no set is expected to hold. The fee-lane output keeps the fee input's label. A
dummy's label is a free witness and is never passed on.

With `assocRoot` not 0, the main label (when a main input is real) and the fee-lane label (when the fee input is
real) must be leaves of that depth-24 tree, hashed as the commitment tree is. With `assocRoot = 0` the checks are off,
so no transaction depends on any set; the Pool does not check the root. A swap's surplus note is the sixth output
(`rho_s = H(rho; nf_0, nf_1, nf_fee, 5)`) and carries the main label; `publicAmountOut * (surplusP - P_s) = 0` binds
it on a swap only.

**Not yet carried through (a later step):** `@moor/shielded` and the relayer still use the 19-input interface and
the 15-word ExtData with `feeLaneMoorFee`.

ExtData, in Solidity struct order (every field static, so `abi.encode` is 14 words of 32 bytes): `address
recipient`, `address relayer` (zero: ANY), `int256 extAmount`, `uint256 relayerFee`, `uint256 refund`,
`uint256 moorFee`, `uint256 deadline`, `address token`, `bytes32[5] ciphertextHashes`
(main outputs 0 to 3, then the fee output), `bytes32 swapDataHash` (zero outside a swap). The field count is
ADR-0030's; putting `swapDataHash` last is **provisional** (ADR-0030 leaves the exact layout open). `Pool.sol` hashes
the same 14-word struct (`feeLaneMoorFee` left with ADR-0033). On a swap, `swapDataHash = keccak256(abi.encode(SwapData))` with `SwapData = (address
tokenOut, uint128 minOut, bytes path, uint256 surplusP, bytes32 surplusCiphertextHash)` (`encodeSwapData` and
`swapDataHash` in `src/swap-data.ts`, also provisional); `swapFeeOf` and `swapFeeOnTop` give the 0.20% swap fee the
Pool checks.

### MOOR fees

A withdrawal pays `moorFee`, 0.10% of the amount entered E = `abs(extAmount) + moorFee`, the fee included (ADR-0019
R1), rounded to the nearest base unit with an exact half rounded up: `fee = (E * 10 + 5,000) / 10,000` (ADR-0025).
Since E contains the fee, a valid fee f satisfies `f = fee(paid out + f)`; `moorFeeOnTop` in `src/ext-data.ts`
gives the smallest such f, and for a few amounts f + 1 is consistent too (the proof binds the one chosen). The
relayer fee and the refund leave through the fee lane with no MOOR fee and are not in E, also when the main lane is
the native coin (ADR-0033). A Private Send to a MOOR address pays nothing, relayed or not; deposits pay nothing.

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
| `JoinSplit(32, 24)`       |        **52,074** | 20 public inputs, 330 private inputs; see below                                     |

The ADR-0034 circuit measures 52,074: the ADR-0030 circuit's 38,647 below, less the 128-bit range of the fee-lane
MOOR fee, plus two association paths at depth 24, the deposit and mixed labels, the label switches and the bound
surplus `P` (the proposal estimated about 51,700). 52,074 + 20 + 1 fits 2^16 with 13,441 to spare.

`JoinSplit(32)` breakdown before ADR-0034 (ADR-0030 circuit):

| Part                                                                                                                                                 |     Count | Constraints |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------: | ----------: |
| `A = [ask]B`                                                                                                                                         |         1 |       1,002 |
| `ok = H(A.u, A.v, nk)`                                                                                                                               |         1 |         480 |
| Input: range 128 + `owner_d` 240 + `P` 480 + `cm` 480 + path 7,744 + root gate 1 + dummy flag 2 + `nf` 480                                           | 3 x 9,555 |      28,665 |
| Output: range 128 + `rho` 480 + `P` 480 + `cm` 480                                                                                                   | 5 x 1,568 |       7,840 |
| Selectors 4 x (boolean 1 + asset 1 + value 1)                                                                                                        |           |          12 |
| Nullifiers distinct 3, public amount sign and magnitude 130, asset binding 1, relayer fee, refund and fee-lane MOOR fee ranges 384, ExtData square 1 |           |         519 |
| `publicAmountOut` range 128, output-asset binding 1                                                                                                  |           |         129 |
| **Total**                                                                                                                                            |           |  **38,647** |

Against the estimates: ADR-0030 P3 put the changed circuit at about 38,700; the measured 38,647 is 4,717 above the
P1 circuit's 33,930 (1,440 for the nested commitment on six notes, 2 x 1,568 for the two extra outputs, 141 for the
selectors and the second balance). With 19 public inputs, 38,647 + 19 + 1 = 38,667 fits **2^16 (65,536)** with
26,869 to spare, so the setup size of ADR-0024 C3 is unchanged; it stays above 2^15 (32,768). Three Merkle paths
alone are 23,232. One spending key per proof (instead of one per input) saves 2 x 1,482 = 2,964.

The tests assert these numbers, so a change shows up as a failing test.

## Keys are test-only

`test/groth16.test.ts` (`MerkleInclusion(32)`, 2^13) and `test/groth16-joinsplit.test.ts` (`JoinSplit(32)`, 2^16)
each run one Groth16 setup, prove and verify with an **UNSAFE** powers of tau (`test/unsafe-ptau.ts`): one local
contribution with fixed, published entropy and no phase-2 contribution. Anyone can forge proofs against those
keys. They live in `build/unsafe-test-keys/` (git-ignored, with all of `build/`) and must never leave a test.
Production keys need a real multi-party ceremony; none exists yet. The tooling for it is in the next section.

## Trusted setup ceremony

`scripts/ceremony/` runs the Groth16 setup for production keys: a phase 1 (Powers of Tau) shared by every circuit,
then one phase 2 per circuit, with a transcript that anyone can re-check. It is generic: a circuit is named by its
source path. **The real ceremony runs only once the circuits are frozen** (after review, and after P2's Private
Swap changes, if any reach `JoinSplit`). Any change to a circuit's R1CS throws its phase 2 away; phase 1 carries
over. Protocol background: `docs/cryptography/trusted-setup.md` in the protocol repository, ADR-0018 R9 and
ADR-0024 C3 (at least 2^16).

```sh
pnpm --filter @moor/circuits ceremony           # lists the commands
pnpm --filter @moor/circuits ceremony:dry-run   # the whole ceremony on this machine, UNSAFE, into build/ceremony/dry-run
```

### Phase 1: there is no public BLS12-381 Powers of Tau that snarkjs can use as it is

Checked on 2026-12-10, building on `trusted-setup.md` section 1:

- Every published `.ptau` file, including the table in the snarkjs 0.7.6 README (`powersOfTau28_hez_final_*`,
  from the Perpetual Powers of Tau), is on **BN254**. They cannot be used with `--prime bls12381`.
- An existing **BLS12-381 Powers of Tau** (2^21, 87 contributions and a Bitcoin-block beacon) has every
  element Groth16 needs. It is published only as its own transcript (107.5 GB on archive.org) and parameter
  files, in a format snarkjs cannot read directly: the compressed-point flags differ, so a converter must re-encode
  every point, and the snarkjs hash chain then cannot match its attestations. Using it needs that converter,
  an independent point-by-point and subgroup check, and owner approval for the download
  (`trusted-setup.md` 1.5 and section 8). None of this exists yet.
- Another phase 1 is BLS12-381 at 2^27 in the same family of formats, about 36 GB per response, with no
  public download location found.
- A third BLS12-381 ceremony is but has no `alpha` and `beta` powers and only 65 G2 powers, so it
  cannot serve Groth16 at all.
- Projects that built on that file used their own tools and formats; none published a snarkjs
  `.ptau`.

So the scripts support both paths. `p1-new` runs **MOOR's own phase 1** as a multi-party ceremony with snarkjs
(`trusted-setup.md` 4.2). `p1-import` takes a public `.ptau` pinned by its published BLAKE2b-512, runs
`powersoftau verify` on it and uses it as is; it is there for a converted file or any future public
BLS12-381 file. The team chose `p1-new` on 2026-12-10 (decision 1 below).

Size: `JoinSplit(32, 24)` has 52,074 constraints and 20 public inputs, so its key needs 2^16. The dry run uses 2^16;
`trusted-setup.md` recommends 2^18 for a real phase 1, which leaves room for a larger circuit without a new phase 1.
snarkjs refuses a circuit too large for the phase-1 file at `p2-new`.

### Roles and steps

- **Coordinator** (MOOR): starts each phase, checks each returned file with snarkjs before accepting it, keeps the
  queue, announces and applies the beacons, publishes everything. A coordinator cannot learn the toxic waste, but
  it can censor or reorder contributors; that is why every step is public and checkable.
- **Contributors**: each takes the newest file, runs one contribution on their own machine (offline or freshly
  booted if they can), publishes the printed contribution hash through their own channel (a signed message or post),
  sends the file back and deletes the machine state. Contribute to every circuit of the version in one session: a
  circuit with fewer contributions is the weakest link.
- **Verifiers** (anyone): download the published directory and run `verify-all`.

```sh
D=build/ceremony/v1          # one directory per crypto_version
C=joinsplit_32

# Phase 1 (once), or p1-import with a pinned public file instead
pnpm --filter @moor/circuits ceremony p1-new --dir $D --label "MOOR v1" --power 18
#   for each contributor, on their machine:
pnpm --filter @moor/circuits ceremony contribute --in pot_000N.ptau --out mine.ptau --name "Jane Doe"
#   coordinator, with the returned file and receipt:
pnpm --filter @moor/circuits ceremony p1-accept --dir $D --file mine.ptau --receipt mine.ptau.receipt.json \
  --contributor-id github:janedoe --attestation https://...
#   after the last contribution is accepted and its hash published: announce a drand round in the future
pnpm --filter @moor/circuits ceremony beacon-announce --dir $D --source drand-quicknet --round <R> --iterations-exp 30
#   once drand has emitted round R (https://api.drand.sh/<quicknet chain hash>/public/<R>):
pnpm --filter @moor/circuits ceremony p1-beacon --dir $D --randomness <hex> --signature <hex>
pnpm --filter @moor/circuits ceremony p1-prepare --dir $D

# Phase 2 (per circuit), same pattern
pnpm --filter @moor/circuits ceremony p2-new --dir $D --circuit circuits/main/$C.circom
pnpm --filter @moor/circuits ceremony contribute --in ${C}_000N.zkey --out mine.zkey --name "Jane Doe"
pnpm --filter @moor/circuits ceremony p2-accept --dir $D --circuit $C --file mine.zkey --receipt mine.zkey.receipt.json \
  --contributor-id github:janedoe
pnpm --filter @moor/circuits ceremony beacon-announce --dir $D --circuit $C --source drand-quicknet --round <R> --iterations-exp 30
pnpm --filter @moor/circuits ceremony p2-beacon --dir $D --circuit $C --randomness <hex> --signature <hex>
pnpm --filter @moor/circuits ceremony p2-finalize --dir $D --circuit $C
pnpm --filter @moor/circuits ceremony verifier --dir $D --circuit $C --name JoinSplitVerifierV1
pnpm --filter @moor/circuits ceremony check-verifier --dir $D --circuit $C --input <witness input.json>

# Anyone
pnpm --filter @moor/circuits ceremony verify-all --dir $D --recompile
```

### Solo setup by the team (ADR-0044)

The launch keys are made by the team alone, on a machine the team controls, in one sitting of a few hours
(each beacon waits at least an hour for its drand round). Run from the repository root, offline if possible except
for the two drand reads:

```sh
D=build/ceremony/v1
C=joinsplit_32

# Phase 1, power 18
pnpm --filter @moor/circuits ceremony p1-new --dir $D --label "MOOR v1" --power 18
pnpm --filter @moor/circuits ceremony contribute --in $D/phase1/pot_0000.ptau --out mine.ptau --name "MOOR team"
pnpm --filter @moor/circuits ceremony p1-accept --dir $D --file mine.ptau --receipt mine.ptau.receipt.json \
  --contributor-id team
#   pick a drand quicknet round at least an hour ahead (rounds are every 3 s; the current one is at
#   https://api.drand.sh/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971/public/latest),
#   post its number publicly, then:
pnpm --filter @moor/circuits ceremony beacon-announce --dir $D --source drand-quicknet --round <R> --iterations-exp 30
#   once round R is out, read its randomness and signature from .../public/<R>:
pnpm --filter @moor/circuits ceremony p1-beacon --dir $D --randomness <hex> --signature <hex>
pnpm --filter @moor/circuits ceremony p1-prepare --dir $D

# Phase 2
pnpm --filter @moor/circuits ceremony p2-new --dir $D --circuit circuits/main/$C.circom
pnpm --filter @moor/circuits ceremony contribute --in $D/phase2/$C/${C}_0000.zkey --out mine.zkey --name "MOOR team"
pnpm --filter @moor/circuits ceremony p2-accept --dir $D --circuit $C --file mine.zkey --receipt mine.zkey.receipt.json \
  --contributor-id team
pnpm --filter @moor/circuits ceremony beacon-announce --dir $D --circuit $C --source drand-quicknet --round <R2> --iterations-exp 30
pnpm --filter @moor/circuits ceremony p2-beacon --dir $D --circuit $C --randomness <hex> --signature <hex>
pnpm --filter @moor/circuits ceremony p2-finalize --dir $D --circuit $C

# Verifier into packages/contracts, checked with a real proof
pnpm --filter @moor/circuits ceremony verifier --dir $D --circuit $C --name JoinSplitVerifierV1
pnpm --filter @moor/circuits ceremony check-verifier --dir $D --circuit $C --input <witness input.json>
```

`contribute` draws its entropy from the operating system and never prints or stores it. Delete `mine.ptau` and
`mine.zkey` once accepted, and restart the machine. Publish `$D` (transcript, files, receipts) to moor-ceremony;
`verify-all --dir $D --recompile` lets anyone re-check it. The final key served to the app is
`$D/phase2/$C/${C}_final.zkey`, renamed `joinsplit.zkey`, next to the circuit's `joinsplit.wasm`.

### Phase 2 through the coordinator (ADR-0040, ADR-0041)

For `JoinSplit(32, 24)` phase 2 runs in the browser: contributors use the app's `/ceremony` page and the public
coordinator (`moorcash/moor-ceremony`, on Cloudflare) checks and stores each key. The steps above still frame it:

1. Run phase 1 here to `p1-prepare` (power 18, ADR-0041), then `p2-new`. Upload `pot_final.ptau` and
   `phase2/joinsplit_32/joinsplit_32_0000.zkey` to the coordinator's R2 bucket. Its r1cs is the frozen one
   (`0af6ab28…`, the same file `build/main/` and the coordinator compile).
2. When the window closes, download the accepted keys `joinsplit_32_0001.zkey` … in order, with the coordinator's
   `transcript.json`, and record each here with `p2-accept --file <key> --contributor-id <name in transcript.json>`.
   `p2-accept` checks each one again from the r1cs, so the coordinator's own checks are not trusted.
3. Announce the beacon, then `p2-beacon`, `p2-finalize`, `verifier` and `check-verifier` as above. The contract goes
   to Robinhood Chain as in packages/contracts README, "Deploying on Robinhood Chain".

What each step enforces:

- `contribute` takes 64 bytes from the operating system's CSPRNG as entropy (snarkjs hashes in 64 more of its own).
  The entropy is never printed, logged or written. The receipt holds only public values: the name, the
  contribution hash, the output file's hash and a timestamp.
- `p1-accept` and `p2-accept` run `powersoftau verify` or `zkey verify` (against the circuit's initial key) on the
  returned file, and accept it only if its contribution list is exactly the recorded list plus one new entry, and if
  it matches the receipt. A file built on an older state is refused.
- `beacon-announce` closes the phase to contributions and only takes a drand `quicknet` round that is emitted after
  the last accepted contribution and at least `--min-lead-minutes` (default 60) in the future. `p*-beacon` refuses
  to run before that round's time and checks that the randomness is SHA-256 of the round signature. The round's
  BLS signature itself must be checked with drand's own client; these scripts do not.
- `p1-prepare` and `p2-finalize` re-verify the whole chain (for phase 2 from the r1cs, `zkey verify`) and record the
  full snarkjs output.
- `verifier` renders the Solidity verifier with the same generator as `sol:verifier`. A dry run must use a name
  with `UNSAFE` and its contract stays in the ceremony directory; a real ceremony must use a name without `UNSAFE`
  and writes into `packages/contracts/src/verifiers/`. The renderer currently targets `IJoinSplitVerifier` (19
  public inputs, the length of `PUBLIC_INPUTS`); a second circuit needs its own interface there.
- `check-verifier` proves a witness with the final key, checks it with snarkjs, then builds a throwaway Foundry
  project with the generated verifier and runs a forge test: the proof passes, and changing any one public input
  makes it fail.

### Transcript format

`transcript.json` (`moor-trusted-setup/v1`), next to every file it names:

- `label`, `dryRun`, `curve`, `toolchain` (snarkjs, circom, node versions), `createdAt`;
- `phase1`: `power`, `origin` (`moor` or `import`), `steps`, the beacon announcement, and `final` (the prepared
  file);
- `phase2.<circuit>`: `source`, `sourceCommit`, `sourceDirty`, the `r1cs` and `wasm` files, `constraints`,
  `publicInputs`, `steps`, beacon, `final`, `verificationKey`, `verifier` (contract name, provenance string,
  SHA-256), and `verifyLog` (the full `zkey verify` output).

Each step is `init`, `import`, `contribution`, `beacon` or `prepare`, with its file (`path`, `bytes`,
`blake2b512`, `sha256`) and the coordinator's timestamp `at`. A contribution adds `contributionHash` (BLAKE2b-512,
as snarkjs prints it), `contributor` (`id` given by the coordinator, `name` written in the file, optional
`attestation` URL) and the contributor's own `contributedAt`. A beacon adds the drand round, chain hash, emission
time, announcement time, iteration exponent, randomness and signature.

`verify-all` checks every file against its hashes, recomputes the deterministic starting files (`pot_0000.ptau`,
`<circuit>_0000.zkey`), runs `powersoftau verify` on the prepared file and `zkey verify` from the r1cs on each final
key, checks that both list exactly the recorded contributions, names and beacon, checks the beacon timing rules
(and refuses the fixed test beacon unless the transcript is marked as a dry run),
re-exports the verification key and re-renders the verifier, and with `--recompile` rebuilds the r1cs and wasm from
the recorded source with the pinned circom. Timestamps are the coordinator's claims; the independent evidence is
each contributor's own published hash.

### Security assumptions

- **1-of-N per phase.** The keys are sound if at least one contributor in phase 1 and at least one in that
  circuit's phase 2 generated their entropy honestly and destroyed it. Anyone who learns all of phase 1's secrets
  and a circuit's phase-2 secret can forge proofs for that circuit, and forged notes look like real ones.
- The beacon only removes the last contributor's ability to bias the result; it adds no secrecy. It assumes fewer
  than drand's threshold of League of Entropy nodes collude.
- snarkjs 0.7.6 checks pairings, not that points lie in the prime-order subgroups (`trusted-setup.md` 1.5).
  An independent subgroup check of the final files is not part of these scripts yet (open point below).
- A passing `verify-all` shows the transcript is consistent. It says nothing about whether the circuit is sound.

### What is published

The whole ceremony directory: `transcript.json`, every intermediate `.ptau` and `.zkey`, the r1cs and wasm, the
final key, `verification_key.json` and the verifier source, on content-addressed storage and in a public repository.
Each contributor publishes their own contribution hash. The deployed verifier's bytecode must embed exactly the
published verification key (spec section 12 and `trusted-setup.md` 3.3).

### Switching from the UNSAFE test keys

1. Run the ceremony; `verifier --name JoinSplitVerifierV1` writes the production contract into
   `packages/contracts/src/verifiers/` with `UNSAFE_TEST_KEYS = false`.
2. Deploy that contract and pass its address as `MOOR_POOL_VERIFIER` to `script/DeployPool.s.sol`; the script
   already refuses an UNSAFE verifier on any chain other than Anvil and Base Sepolia. A deployed pool's verifier
   cannot change, so the switch is a new pool (spec section 12).
3. The app and SDK prove with the ceremony's `<circuit>_final.zkey` and `<circuit>.wasm`; ship them with their
   SHA-256 from the transcript and check both before proving (`@moor/shielded` takes the artifacts as input).
4. The forge tests and `sol:fixtures` keep the UNSAFE test verifier and keys; nothing changes there.

### Dry run (2026-12-10, this machine)

First on the P1 circuit (33,930 constraints, 15 public inputs), before the ADR-0030 change. `ceremony:dry-run` on
`JoinSplit(32)`: MOOR phase 1 at 2^16 with three test contributors (`dry-run-alice`, `-bob`,
`-carol`), a forked contribution refused, the fixed **test** beacon (`--iterations-exp 10`), prepare; phase 2 with
the same three contributors and the test beacon; finalize; `JoinSplitVerifier_UNSAFE_DRY_RUN`; a proof of the
relayed-withdrawal fixture, accepted by snarkjs and by the generated verifier in forge, rejected with any public
input changed; `verify-all --recompile`. Result: every step passed, forge 2/2 tests, `verify-all` 9/9 checks, recompiled r1cs identical (sha256 `2d24efc7c944798a...`). Times on this machine (one run, load not controlled): phase-1 contribution plus accept about 50 s each, `prepare phase2` at 2^16 about 14 min, `zkey new` about 55 s, phase-2 contribution plus accept 12 to 20 s each, finalize about 50 s, `verify-all --recompile` about 2.5 min, 23 min in all, 590 MB on disk.

Repeated on the ADR-0030 circuit (38,647 constraints, 19 public inputs) into `build/ceremony/dry-run-adr0030`: phase 1
at 2^16 with the same contributors, forked contribution refused, prepare about 10 min, phase 2 and finalize. The
script stopped at the verifier step because `--dir` was relative (forge ran from the contracts package; both
`forge fmt` calls now take absolute paths), so `verifier`, `check-verifier` (with the relayed-swap fixture as input)
and `verify-all --recompile` were run with the CLI: forge 2/2 tests, `verify-all` 9/9 checks.

Everything goes to `build/ceremony/dry-run/` (git-ignored). Those keys are UNSAFE: one machine saw every
contribution.

### Ceremony decisions for the team

1. **Phase-1 source.** (a) MOOR's own phase 1 with `p1-new`: works today, but trust rests only on MOOR's
   contributors. (b) An existing BLS12-381 Powers of Tau through a converter and `p1-import`: much stronger trust (87
   contributions), but needs the 107.5 GB download, a new converter, an independent subgroup checker and review of
   both (`trusted-setup.md` 1.5, 4.1). (c) Extend an existing BLS12-381 chain with MOOR contributions.
   **Answered 2026-12-10: (a), MOOR's own multi-party phase 1.** Safe if at least one contributor is honest, so the
   contributor floor (decision 3) and publicly known outside contributors matter more.
2. **Phase-1 size**: 2^16 (the minimum, ADR-0024 C3) or 2^18 (`trusted-setup.md` recommendation; about 4x the
   per-contributor download and compute of 2^16).
3. **Contributor floor**: `trusted-setup.md` suggests at least 20 per circuit, at least 5 of them publicly known
   people outside MOOR.
4. **Beacon**: drand `quicknet` (implemented) versus a Bitcoin or Ethereum block hash (not implemented; needs a
   large iteration count against miner grinding), and the iteration exponent (30 suggested, untimed).
5. **Coordination**: a plain queue with these scripts (implemented) versus a hosted coordinator; the known snarkjs
   coordinator is archived and its BLS12-381 support is unverified.

## Open points

- The sponge capacity encoding (`tag + n * 2^248`) was confirmed by the team (ADR-0023 R3). The use of the sponge
  for the 1-input empty leaf is this package's reading and still needs the design review.
- `MerkleRoot` takes path bits as inputs. `SpendNote` in `joinsplit.circom` derives the nullifier's position from
  the same bits (`hash-and-tree.md` 5.4); any other circuit that outputs a nullifier must do the same.
- `SpendAuthKey` accepts an `ask` that is a multiple of r_J (A the identity). The design only requires `ask` in
  `[1, r_J)` off circuit, so this is not a deviation; worth a look in the P3 review.
- No independent review of the circom templates yet; the tests compare against the TypeScript reference and the
  reference KAT only.
- The ceremony scripts have no independent subgroup check of the phase-1 and phase-2 points; snarkjs does not
  do one. It is needed before a real ceremony, together with a review of `scripts/ceremony/`.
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
5. **Relayer fee and refund are two public inputs**, each range-checked to 128 bits in the circuit (the fee-lane
   MOOR fee was a third until ADR-0033). One input holding their sum would save one public input (about 9k gas) and
   128 constraints; the contract would then pass the sum, since both parts are already bound through `extDataHash`.
6. **Public amount encoding.** A private sign bit plus a 128-bit magnitude, so the public amount is `+x` or
   `r - x` with `x < 2^128`; the contract computes it as `extAmount - moorFee`. The MOOR fees and their E are in
   "MOOR fees" above; the fee lane's fee is its own public input rather than part of the public amount, so the
   main lane's balance equation is unchanged.
7. **rho of the five outputs** is `H(MOOR/v1/rho; nf_0, nf_1, nf_fee, j)`, the proposal's form with the fee
   lane's nullifier added (same cost: 4 inputs, 2 permutations).
8. **ExtData layout** as listed above; `refund_token` is dropped because D8 recovers the refund in native coin, and
   there are five ciphertext hashes (one per output) and `swapDataHash` last (provisional, ADR-0030). `relayer`
   stays in the struct and is always zero.
9. **rcm derivation:** `BLAKE2b-512(personal "MOOR_v1_ExpandSd", rseed || 0x05 || rho as 32 bytes LE) mod r`,
   a PRF^expand construction with MOOR's personalisation; the 11-byte diversifier enters `owner_d` as a little-endian
   integer.
10. **Size above 2^15.** 52,074 constraints need a 2^16 phase-1 file (ADR-0030 P3 keeps 2^16); 2^15 is out of
    reach.
11. **Key root labels (ADR-0012 D5).** `sk = BLAKE2b-256("MOOR_v1_Acct____", m || chain_family || chain_id ||
account (4 B LE))` and `ask`, `nk` from `PRF("MOOR/v1/kdf/ask" | "MOOR/v1/kdf/nk", sk)` follow
    `key-hierarchy.md` 3.1, but the proposal marks the D5 message text and labels as unreviewed. The signature
    step `m = BLAKE2b-512(personal "MOOR_v1_SigSeed", r || s)` is not implemented here: that personalisation is
    15 bytes and BLAKE2b needs exactly 16, so it needs a corrected label (for example `MOOR_v1_SigSeed_`).
