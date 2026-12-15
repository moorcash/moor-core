# @moor/contracts

Solidity contracts for MOOR, built with Foundry.

> Experimental. Use at your own risk. The parked public swap and limit-order contracts provide no privacy.
>
> **The shielded pool runs on UNSAFE test keys.** `src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol` comes from a
> powers of tau with published entropy and no phase-2 contribution: anyone can forge a proof it accepts, and so move
> anything a pool built on it holds. It exists for tests, Anvil and Base Sepolia. No production key exists until the
> multi-party ceremony, and no real funds go in before the P3 review (ADR-0021 R1).

> **Parked (ADR-0031, 2026-12-14).** Public mode is parked by the team. `src/MoorSwap.sol`, `src/MoorLimit.sol`,
> their deploy scripts (`script/DeploySwap.s.sol`, `script/DeployLimit.s.sol`) and `scripts/limit-keeper.mjs` stay
> here with their tests, but they are not deployed on any chain, not reviewed and not used by the app. Bringing them
> back needs a new team decision. ADR-0031 is in the protocol documentation repository.

## What is here

| Path | What it is |
|---|---|
| `src/MoorSwap.sol` | Public swap contract. Takes the swap from the caller, keeps the 0.05% MOOR fee from the input, calls one router on a list fixed at deployment (Uniswap SwapRouter02) and returns the output plus any unspent input to the caller in the same transaction. Fee recipient, fee rate and router list are fixed in the constructor. |
| `src/MoorLimit.sol` | Public limit orders. A keeper fills an order once its price is met, and the keeper's gas is taken from the amount the user receives, up to a cap the user sets. No owner, admin, pause or upgrade path, and no user funds held beyond one transaction. |
| `src/RelayerRegistry.sol` | Relayer listing and staking, deployed once on Robinhood Chain for relayers on every chain. A relayer registers the URL clients send proofs to and stakes the token fixed at deployment; it is active while its stake is at least the fixed minimum. Clients read the registry; vaults never do. No slashing, no owner, admin, pause or upgrade path, and unstaking waits a delay fixed at deployment. With a burn configured its constructor deploys one `RelayRouter`, the only caller of `burnFor`. |
| `src/RelayRouter.sol` | Relayed `transact` and `swap` for any Pool (ADR-0043 F3). Burns, from the calling relayer's stake, MOOR worth `burnBps` of the relayer fee at the MOOR/WETH Uniswap v3 time-weighted price over `twapWindow` (sent to `0x…dEaD`), calls the Pool, and forwards the relayer fee the Pool paid it to the relayer in the same call. Accepts the native coin only during a relay. No owner, admin, pause, upgrade or setter. A transaction sent straight to the Pool pays no burn. |
| `src/libraries/TwapQuote.sol` | Mean tick over a window and a quote at a tick, following Uniswap v3's TickMath, FullMath and OracleLibrary rewritten for Solidity 0.8; checked against a 120-digit reference and a live Robinhood Chain pool. |
| `src/pool/Pool.sol` | The one shielded pool of a chain: `transact` for deposit, private send and withdrawal, `swap` for the Private Swap (ADR-0030). Checks a `JoinSplit(32, 24)` proof of `@moor/circuits` (2 main inputs and 4 main outputs plus the fee lane, so five notes per transaction), keeps the shared depth-32 Poseidon2 tree, every past root and the nullifier set, and holds no funds. Builds the 20 public inputs itself: `publicAmount` from ExtData by the fee rule, `publicAsset` from the vault's token, `publicAmountOut` and `publicAssetOut` from the swap data (zero outside a swap), `feeAsset` and `domain` from the deployment, `extDataHash = keccak256(abi.encode(extData)) mod r` over the 14-word ExtData, `relayerFee` and `refund` from ExtData after checking them, `assocRoot` from the transaction and `surplusP` from the swap data (zero outside a swap). `transact` requires `swapDataHash == 0`. Deposits go into the asset's vault; a withdrawal pays the recipient from that vault and accrues its 0.10% MOOR fee there; the relayer fee (to `msg.sender`) and the refund (to the recipient) come from the native-coin vault with no MOOR fee on them (ADR-0033). The relayer fee and refund are capped per transaction (`maxRelayerFee`, `maxRefund`). `swap` runs a Private Swap in one transaction: the input vault accrues the 0.20% swap fee and hands `amountIn` to the chain's SwapRouter02 (`exactInput` for every path, one hop included, with `amountOutMinimum = minOut`, ADR-0030 P8), the output vault measures and credits what arrives (no deposit cap), the proof's notes hold `minOut` and the Pool appends the surplus note `H(note-cm; D, surplus, asset_out, P_s)` from the user's `surplusP`. Verifier, vault list, caps, router, wrapped native coin and domain are fixed at deployment. |
| `src/pool/Vault.sol` | One per asset (native coin or one ERC-20), deployed by the Pool's constructor; only that Pool can make it take a deposit, pay out or accrue a fee. Fixed per-deposit cap. Two counters: the ADR-0002 `backed` for user funds (measured deposits in, every payout and fee out) and `accruedFees` for MOOR fees not yet swept; balance >= `backed + accruedFees` (more only after a donation or swap input the router left), and a payout or sweep reverts if the balance would fall below what is still owed. `sweepFees()` takes no argument and anyone may call it: it sends `accruedFees` to the fixed fee recipient and never touches `backed`. An issuer freezing one vault blocks only the transactions that touch it. For a swap, `swapOut` approves exactly `amountIn` to the fixed router, lets it take at most that (provisional: what it does not take stays as excess outside `backed`) and leaves no allowance; `prepareSwapCredit` and `creditSwap` bracket the router call in the output vault, holding its guard so nothing else moves its balance while the output is measured. The native coin is wrapped to WETH before the router call and unwrapped by the native vault after it; `receive` accepts the coin only from WETH, in the native vault. |
| `src/libraries/Poseidon2T3.sol`, `src/libraries/MerkleZeros.sol` | Generated from `@moor/circuits`: the Poseidon2 permutation (BLS12-381,t = 3, 8/56) unrolled in Yul with its 2-to-1 compression, and the zero hashes and node tags of the tree. Do not edit by hand. |
| `src/libraries/IncrementalMerkleTree.sol` | Append-only depth-32 tree, the on-chain twin of the TypeScript tree; inserts a transaction's notes as one batch (five, or six with a swap's surplus note). |
| `src/interfaces/ISwapRouter02.sol`, `src/interfaces/IWETH9.sol` | The `exactInput` call of Uniswap's SwapRouter02 (`IV3SwapRouter`: no deadline field; the Pool checks the deadline) and WETH9's `deposit` and `withdraw`. |
| `src/interfaces/IJoinSplitVerifier.sol` | The verifier the Pool calls: 512-byte EIP-2537 proof, the 20 public inputs of the ADR-0034 circuit in circuit order (order provisional until the circuit is frozen). |
| `src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol` | Generated Groth16 verifier on the EIP-2537 precompiles (G1MSM, G1ADD, pairing) with the **UNSAFE test** verification key baked in. Inputs must be below r; malformed points make the precompile call fail and the proof is rejected. |
| `script/DeployPool.s.sol` | Deploys a Pool and its vaults from environment variables (below). Deploys or accepts the UNSAFE test verifier only on Anvil (31337) and Base Sepolia (84532). |
| `test/fixtures/` | Test data only: Poseidon2 and tree vectors from the TypeScript reference, the UNSAFE test verification key, and real proofs of twelve transactions against it (`pool-transactions.json`): eight P1 actions and four Private Swaps. |
| `test/mocks/PrivateSwapMocks.sol` | Test-only WETH9 (with WETH9's 2,300 gas `withdraw`) and a SwapRouter02 stand-in: fixed rate per token pair, real path parsing for one and more hops, and switches to ignore the minimum, take less than `amountIn` or call back mid-swap. |
| `src/index.ts` | Typed ABIs for TypeScript (`@moor/contracts`), generated from the Foundry build. |
| `script/DeploySwap.s.sol` | Deploys `MoorSwap` with constructor arguments read from the environment; stops if the chain id differs from `MOOR_SWAP_CHAIN_ID`. |
| `script/DeployLimit.s.sol` | Deploys `MoorLimit`. |
| `script/DeployRegistry.s.sol` | Deploys `RelayerRegistry`; stops if the chain id differs from `MOOR_REGISTRY_CHAIN_ID`. Reads `MOOR_REGISTRY_STAKE_TOKEN`, `MOOR_REGISTRY_MIN_STAKE` and optional `MOOR_REGISTRY_UNSTAKE_DELAY` (seconds, default 604800). With `MOOR_REGISTRY_PRICE_ORACLE` (the MOOR/WETH Uniswap v3 pool) it also takes `MOOR_REGISTRY_WRAPPED_NATIVE`, `MOOR_REGISTRY_BURN_BPS` and optional `MOOR_REGISTRY_TWAP_WINDOW` (default 1800) and deploys the relay router; that pool needs enough observation history for the window, or relays through the router revert. |
| `scripts/limit-keeper.mjs` | Keeper that watches open limit orders and fills them through `MoorLimit`. |

## What is deliberately not here

No batch execution, production verifier or trusted setup. The pool above is built against the ADR-0030 circuit
interface (recorded, not frozen) and is not reviewed; its verifier runs on UNSAFE test keys. The Phase A prototypes
(backing ledger, asset allowlist, verifier and fee registries) were removed on 2026-12-15: the pool never used them.

No contract has an owner, admin, pause, freeze, seize, withdraw-only switch, upgrade path or token recovery function
(ADR-0002, master spec Part II section 5). `test/NoPrivilegedPowers.t.sol` probes for those selectors and fuzzes
arbitrary calls against the pool and vaults. `scripts/export-abis.mjs` also fails if a deployable contract gains a
state-changing function that is not on its reviewed list (today the relayer's own calls on `RelayerRegistry`,
`Pool.transact` and `Pool.swap`, the pool-only calls on `Vault` and its argument-free `sweepFees`).

## Open decisions these contracts depend on

- **Parameter changes.** A pool's vault list, caps, router and verifier are fixed at deployment; adding an asset
  means a new pool. Whether and how that happens (who proposes, notice period, how it is announced) is not decided.

Pool choices where the design documents are silent (each needs a yes or a different answer):

- **MOOR fee on every coin that leaves (team ruling F1, 2026-12-10).** 0.10% of the amount entered E, the fee
  included, to the nearest base unit with an exact half rounded up: `fee(E) = (E * 10 + 5,000) / 10,000` (ADR-0019
  R1, ADR-0025). The contract does not take E as input; it reads E from ExtData and requires each fee f to satisfy
  `f == fee(E)`:
  - `moorFee` (main lane, withdrawals only): E = `|extAmount| + moorFee`, also when the main lane is the native coin.

  The relayer fee and the refund leave through the fee lane with no MOOR fee (ADR-0033 F1), so a Private Send to a
  MOOR address and a deposit pay nothing, relayed or not. For a few amounts two adjacent fees
  are both consistent (two different E); the proof binds whichever the wallet chose (`moorFeeOnTop` in
  `@moor/circuits` gives the smaller).
- **Fee lane caps (team ruling F2, 2026-12-10).** Refunds are on in P1. Each Pool fixes `maxRelayerFee`
  (nonzero) and `maxRefund` at deployment and rejects anything above them before the proof. Neither pays a MOOR fee
  (ADR-0033), and the caps are sanity bounds: the relayer fee and refund are meant for gas, and under binding ANY the
  submitter can be the user's own fresh address. `maxRefund = 0` turns refunds off as an explicit choice; the deploy
  script defaults to 0.001 ether.
- **pool_id in D** is the Pool's address left-padded to 32 bytes, and D, `feeAsset` and every `asset_id` use the
  deployment chain id, fixed at construction. After a chain fork both sides keep the old values, so a proof replays
  on both (F-18 proposed reading the chain id at run time instead).
- **Wiring.** The Pool deploys its vaults with `new` in its constructor, so a vault's `pool` is fixed before anything
  can call it. The asset list is fixed per Pool: a new asset means a new Pool (and a new tree).
- **Deposits** pull ERC-20 from `msg.sender`, who approves the token's vault (not the Pool), and must arrive in full.
  `recipient`, `refund` and `moorFee` must be zero on deposits and sends; a withdrawal needs a recipient.
- **Deposit screening (ADR-0037).** Each Pool takes an immutable `sanctionsOracle` at deployment
  (`DeployPool.sanctionsOracleFor(chainId)`: the Chainalysis Sanctions Oracle on Ethereum, Arbitrum One, OP Mainnet,
  BNB Chain and Base; zero on Robinhood Chain and test chains). A deposit reverts with `SanctionedDepositor` when the
  oracle answers that `msg.sender` is listed. It fails open: no oracle, a revert, a call that runs out of its 100,000
  gas or an answer that is not one ABI word lets the deposit through. Nothing else reads the oracle, so withdrawals,
  sends and swaps never depend on it.
- **Association root (ADR-0034).** `Transaction.assocRoot` is the root of the association set the proof's labels
  are proven against, or 0 for none. The Pool requires it below r, passes it to the verifier as a public input and
  emits `AssociationRoot(root)` when it is not 0. It never compares it with any list: no contract can refuse a
  transaction because of a set.
- **Ciphertext hashes** in ExtData are `keccak256` of each ciphertext; the Pool checks them and logs the ciphertexts
  in `NoteCommitted`.
- **Fee accrual and sweep (team ruling F3, 2026-12-10).** MOOR fees stay in the vault of their asset, in
  `accruedFees`, outside `backed`. `Vault.sweepFees()`, callable by anyone and with no argument, sends all of
  `accruedFees` to the immutable `MOOR_FEE_RECIPIENT` (`0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d`). If an issuer
  froze that address, only that token's sweep reverts; withdrawals send the fee recipient nothing, so they keep
  working and their fees keep accruing. Withdrawals never take from `accruedFees` and a sweep never takes from
  `backed` (unit, fuzz and invariant tests).
- **Deadline.** `block.timestamp <= deadline`; zero means already expired. On a swap this is also the router call's
  deadline: SwapRouter02's exact-input calls carry none.

Private Swap choices (ADR-0030 P5 to P9; the items marked provisional are left open by ADR-0030 and taken here as the
most conservative default, to be confirmed):

- **Checks** before the proof: `extAmount < 0`, `recipient == 0`, `refund == 0`, no `msg.value` (`swap` is not
  payable), `swapDataHash == keccak256(abi.encode(swapData))`, both tokens with vaults and different on the router's
  side (provisional: the native coin counts as WETH, so native against a WETH vault is refused; ADR-0030 does not
  rule on it), a path of whole hops from
  `token` (WETH for the native coin) to `tokenOut`, `minOut > 0`, `surplusP < r`, the swap fee
  `moorFee == swapFee(amountIn + moorFee)` with `swapFee(E) = (E * 20 + 5,000) / 10,000`; the relayer fee pays no
  MOOR fee (ADR-0033). `surplusP` is also a public input (ADR-0034), so the proof binds the surplus note's owner and
  label. After the router call:
  `amountOut >= minOut` (the router checks it too).
- **ExtData layout (provisional).** `ciphertextHashes` grows to `bytes32[5]` and `swapDataHash` is the last field, 14
  words (`feeLaneMoorFee` left with ADR-0033). `SwapData` is `(tokenOut, uint128 minOut, bytes path, surplusP, surplusCiphertextHash)`;
  `encodeSwapData` in `@moor/circuits` matches `abi.encode` (checked on every swap fixture).
- **Event layout (provisional).** `NoteCommitted` per proof output as before, then `SurplusNoteCommitted(leafIndex,
  commitment, value, assetId, ciphertext)` when there is a surplus, and `SwapExecuted(tokenIn, tokenOut, amountIn,
  amountOut, minOut, swapFee)`. The vaults log `SwapSent` and `SwapCredited`.
- **Surplus bound (provisional, not in ADR-0030).** A surplus above `2^128 - 1` reverts the swap: a note's value is a
  u128 in the circuit, so a larger surplus note could never be spent.
- **Router input (provisional).** The router may take at most `amountIn`; taking more reverts (`InputOverspent`).
  SwapRouter02 pays a WETH first hop from its own ETH when it holds enough and then pulls nothing, so anyone who parks
  ETH in the router could otherwise block native and WETH input swaps. What the router does not take is kept in the
  input vault as excess outside `backed` (the native vault unwraps it first). Any allowance left after the call is
  reset to zero.
- **Surplus ciphertext.** Its hash is always bound in `SwapData`; the ciphertext is logged only when there is a
  surplus note.
- **Router and WETH per chain.** Constructor arguments, fixed for the Pool's life; the deploy script only checks that
  they have code. The real addresses are checked on chain before each deployment and are not chosen here.

## Commands

Run from the repository root (or the matching `forge` command inside `packages/contracts`):

```sh
pnpm contracts:deps                                   # forge-std v1.17.0, pinned by commit, into the gitignored lib/
pnpm --filter @moor/contracts run forge:fmt           # forge fmt --check
pnpm contracts:build                                  # forge build
pnpm contracts:test                                   # unit, fuzz and invariant tests
pnpm --filter @moor/contracts run abi:export          # rebuild and regenerate src/index.ts
pnpm --filter @moor/contracts run abi:check           # fail if src/index.ts is stale or an ABI gained a setter
```

Invariant settings are in `foundry.toml` (`[invariant]`, `fail_on_revert = true`). Use `FOUNDRY_PROFILE=ci` for
1,000 fuzz runs per test. The EVM version is Prague, for the EIP-2537 BLS12-381 precompiles; solc 0.8.28 gives the
same bytecode for the earlier contracts under Cancun and Prague.

## Pool: generated code, fixtures and gas

Everything the pool shares with the circuits is generated from `@moor/circuits`, never copied by hand. Run from the
repository root:

```sh
pnpm --filter @moor/circuits sol:poseidon     # Poseidon2T3.sol, MerkleZeros.sol, test/fixtures/poseidon2-vectors.json
pnpm --filter @moor/circuits sol:fixtures     # UNSAFE: verifier, its key and fresh proofs, all from one test key
pnpm --filter @moor/circuits sol:verifier --vk <verification_key.json> --name <ContractName>
```

`sol:fixtures` compiles `JoinSplit(32, 24)`, builds the UNSAFE 2^16 test key (the circuits package's test powers of tau,
cached under its git-ignored `build/`; the first run takes about 15 minutes, later runs about 5), writes
`JoinSplitVerifier_UNSAFE_TEST_KEYS.sol` and `test/fixtures/joinsplit-vk-unsafe-test.json`, and proves twelve
transactions on a fresh pool. The first six: a USDC deposit, an ETH deposit, a relayed private send whose relayer fee
comes from the fee lane, a self-submitted ETH withdrawal, a relayed USDC withdrawal with MOOR fee, relayer fee and refund,
proven against an association set (the fee sits on a half: E = 100,000,500 USDC base units gives 100,000.5, rounded up
to 100,001), and a relayed ETH withdrawal whose relayer fee and refund come from the fee lane, outside E. Then a USDC and an ETH deposit split into
four notes each, and four Private Swaps proved on the root after them, so they can run in any order: USDC to DAI
in one hop, relayed (E = 300,000,250 puts the 0.20% fee on a half, 600,000.5 rounded up to 600,001); ETH to USDC
(native input, relayed); USDC to ETH (native output, relayed); and USDC to WETH to DAI in two
hops, self-submitted. Each swap fixture carries a reference router output and the TypeScript surplus commitment and
root for it. The proofs bind the chain id (84532), the pool address and the token addresses (USDC, DAI, WETH)
written in the fixture; the tests deploy there with `deployCodeTo`. The
verifier and the proofs must always be regenerated together. The large key files stay in the circuits package's
`build/` and are never committed; the committed fixtures are small and test-only.

`sol:verifier` is how a production key drops in: export the ceremony's `verification_key.json` with snarkjs and run it
with a name without `UNSAFE` (a name with `UNSAFE` requires `--unsafe-test-keys`, and the reverse). The result is a
new contract; a new key means a new verifier and a new Pool deployment.

Measured on the fixtures (`forge test --match-test test_gas -vv`; execution gas inside the test, a few thousand gas
apart between proofs and with the tree position, so add 21,000 and calldata for a whole transaction; the relayed USDC
withdrawal sends 2,212 bytes of calldata, 26,308 gas, and the relayed USDC to DAI swap 2,660 bytes, 30,536 gas, with
194-byte test ciphertexts):

| Transaction | Execution gas |
|---|---:|
| Deposit USDC | 1,084,087 |
| Deposit ETH | 1,036,979 |
| Relayed private send (relayer fee from the fee lane, no MOOR fee) | 974,350 |
| Self-submitted ETH withdrawal | 1,018,874 |
| Relayed USDC withdrawal (MOOR fee, relayer fee, refund, proven against an association set) | 1,054,680 |
| Relayed ETH withdrawal (relayer fee and refund from the fee lane, outside E) | 972,648 |
| `swap`, relayed USDC to DAI, one hop, with surplus note (first credit of the DAI vault) | 1,316,328 |
| `swap`, relayed ETH to USDC, native input, with surplus note | 1,153,910 |
| `swap`, relayed USDC to ETH, native output, with surplus note | 1,122,858 |
| `swap`, self-submitted USDC to DAI, two hops, with surplus note | 1,090,763 |
| `sweepFees`, USDC vault (separate transaction, anyone) | 30,475 |
| `sweepFees`, native vault (separate transaction, anyone) | 39,705 |

Of that, `verifyProof` is about 340,000 (20-input G1MSM, one G1ADD, a 4-pair pairing). Every transaction now inserts
five notes (six on a swap with a surplus); against the three-note, 15-input measurements of the two-output circuit
the same six P1 transactions cost between 6,606 and 113,526 gas more, depending mostly on where in the tree the batch
lands. The swap rows run against the mock router, which costs far less than a real Uniswap pool swap
(about 100,000 to 180,000 gas per hop [unverified]); real swap gas is to be measured on a fork. Fees accrue in the
vault instead of being transferred, so a withdrawal no longer pays for a transfer to the fee recipient.

## Local chain

Anvil's printed keys are public test keys for the local chain only. Never put a real key in a command, a file or an
environment variable committed to this repository.

Deploying a pool (Anvil started with `anvil --hardfork prague`, or Base Sepolia):

| Variable | Effect |
|---|---|
| `MOOR_POOL_CHAIN_ID` | Required. The chain the arguments were prepared for; the script stops on any other chain |
| `MOOR_POOL_NATIVE_CAP` | Required. Largest single native-coin deposit, in wei |
| `MOOR_POOL_MAX_RELAYER_FEE` | Required. Largest relayer fee per transaction, in wei; nonzero; a gas-sized sanity bound |
| `MOOR_POOL_SWAP_ROUTER` | Required. The chain's Uniswap SwapRouter02, fixed for the Pool's life; check the address on chain first |
| `MOOR_POOL_WRAPPED_NATIVE` | Required. The chain's wrapped native coin (WETH9), fixed for the Pool's life; check it on chain first |
| `MOOR_POOL_MAX_REFUND` | Largest refund per withdrawal, in wei; default 0.001 ether (refunds are on in P1); set 0 explicitly to turn them off |
| `MOOR_POOL_TOKENS` | Comma-separated ERC-20 addresses that get a vault (default none) |
| `MOOR_POOL_TOKEN_CAPS` | Comma-separated largest single deposit per token, in its base units |
| `MOOR_POOL_VERIFIER` | A deployed join-split verifier; unset deploys the UNSAFE test verifier (Anvil and Base Sepolia only) |

```sh
MOOR_POOL_CHAIN_ID=31337 MOOR_POOL_NATIVE_CAP=10000000000000000000 \
  MOOR_POOL_MAX_RELAYER_FEE=10000000000000000 MOOR_POOL_MAX_REFUND=1000000000000000 \
  MOOR_POOL_SWAP_ROUTER=<SwapRouter02 on this chain> MOOR_POOL_WRAPPED_NATIVE=<its WETH9> \
  forge script script/DeployPool.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --private-key <an anvil test key>
```

Network notes, including the Robinhood Chain
placeholders, are in [docs/networks.md](docs/networks.md).

## Deploying on Robinhood Chain

MOOR launches on Robinhood Chain mainnet (4663) with ETH and USDG and no per-deposit cap (ADR-0042). The Pool's
constructor arguments, checked on chain, are in [`deploy/robinhood.env`](deploy/robinhood.env). Deploy only after
the ceremony is closed, and use your own signer (`--account`, `--ledger` or `--interactive`); no key belongs in this
repository or in a command line someone else can read.

1. Write the ceremony's verifier into `src/verifiers/` and check it accepts a real proof (packages/circuits README,
   "Trusted setup ceremony"):

   ```sh
   pnpm --filter @moor/circuits ceremony verifier --dir <ceremony dir> --circuit joinsplit_32 --name JoinSplitVerifierV1
   pnpm --filter @moor/circuits ceremony check-verifier --dir <ceremony dir> --circuit joinsplit_32 --input <input.json>
   ```

2. Deploy the verifier, then the Pool with it. `DeployPool` stops on any chain but 4663 and refuses the UNSAFE test
   verifier there:

   ```sh
   forge create src/verifiers/JoinSplitVerifierV1.sol:JoinSplitVerifierV1 \
     --rpc-url https://rpc.mainnet.chain.robinhood.com --account <your keystore> --broadcast
   set -a; . deploy/robinhood.env; set +a
   MOOR_POOL_VERIFIER=<verifier address> forge script script/DeployPool.s.sol \
     --rpc-url https://rpc.mainnet.chain.robinhood.com --account <your keystore> --broadcast
   ```

   Without `--broadcast` the script runs against live chain state and changes nothing; on 2026-12-15 that run
   passed with about 9.5 million gas (under 0.0004 ETH at 0.04 gwei).

3. Note the Pool's address and the block it was deployed in. The app takes them as `VITE_MOOR_POOL_ROBINHOOD` and
   `VITE_MOOR_POOL_ROBINHOOD_BLOCK`, with `VITE_MOOR_PROVING_URL` pointing at where `joinsplit.wasm` and the
   ceremony's final `joinsplit.zkey` are served (apps/web `.env.example`).
