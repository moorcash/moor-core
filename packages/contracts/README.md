# @moor/contracts

Solidity contracts for MOOR, built with Foundry.

> Experimental. Use at your own risk. Nothing here provides privacy: public swaps and limit orders are public.
> `script/Deploy.s.sol` refuses every chain except a local Anvil chain (chain id 31337).

## What is here

| Path | What it is |
|---|---|
| `src/BackingLedger.sol` | Abstract per-asset, per-chain `backed` and `claims` counters (ADR-0002). Every change checks `claims <= backed` and that the token balance covers `backed`, and reverts otherwise. Deposits are credited by measured balance change; fee-on-transfer and rebasing tokens are rejected. Outflows can only spend `backed - claims`. Only an inheriting contract can move the counters, and every mover reverts unless the `nonReentrant` guard is active. Counters are keyed by the deployment chain id (`HOME_CHAIN_ID`), so a later chain-id change cannot strand funds. |
| `src/AssetAllowlist.sol` | Asset list fixed in the constructor. No owner, no setter. |
| `src/VerifierRegistry.sol` | `(crypto_version, circuit_id)` to verifier, append-only: entries are never replaced or removed. An optional registrar fixed at construction may append new pairs; `address(0)` makes the constructor entries final. |
| `src/interfaces/IVerifier.sol` | Verifier bound to one `(crypto_version, circuit_id)` pair; proof and public inputs are opaque. |
| `src/interfaces/IShieldedPool.sol` | Interface only, with the versioned proof envelope header. No note logic. |
| `src/FeeScheduleRegistry.sol`, `src/ProtocolFeeSchedule.sol` | Read-only protocol fee rates: Private Swap 0.20%, Private Send 0.10%, Receive, Deposit and Withdraw 0%. No collection. |
| `src/MoorSwap.sol` | Public swap contract. Takes the swap from the caller, keeps the 0.05% MOOR fee from the input, calls one router on a list fixed at deployment (Uniswap SwapRouter02) and returns the output plus any unspent input to the caller in the same transaction. Fee recipient, fee rate and router list are fixed in the constructor. |
| `src/MoorLimit.sol` | Public limit orders. A keeper fills an order once its price is met, and the keeper's gas is taken from the amount the user receives, up to a cap the user sets. No owner, admin, pause or upgrade path, and no user funds held beyond one transaction. |
| `src/RelayerRegistry.sol` | Relayer listing and staking, deployed once on Robinhood Chain for relayers on every chain. A relayer registers the URL clients send proofs to and stakes the token fixed at deployment; it is active while its stake is at least the fixed minimum. Clients read the registry; vaults never do. No slashing, no owner, admin, pause or upgrade path, and unstaking waits a delay fixed at deployment. |
| `src/index.ts` | Typed ABIs for TypeScript (`@moor/contracts`), generated from the Foundry build. |
| `test/mocks/MockVerifier_NOT_SECURE.sol` | Test-only verifier that checks nothing. Labelled `MOCK_NOT_PRIVATE`, refuses to deploy outside chain 31337, and never ships in `src/`. |
| `script/Deploy.s.sol` | Local deploy of the fee registry, an allowlist and a verifier registry. |
| `script/DeploySwap.s.sol` | Deploys `MoorSwap` with constructor arguments read from the environment; stops if the chain id differs from `MOOR_SWAP_CHAIN_ID`. |
| `script/DeployLimit.s.sol` | Deploys `MoorLimit`. |
| `script/DeployRegistry.s.sol` | Deploys `RelayerRegistry`; stops if the chain id differs from `MOOR_REGISTRY_CHAIN_ID`. Reads `MOOR_REGISTRY_STAKE_TOKEN`, `MOOR_REGISTRY_MIN_STAKE` and optional `MOOR_REGISTRY_UNSTAKE_DELAY` (seconds, default 604800). |
| `scripts/limit-keeper.mjs` | Keeper that watches open limit orders and fills them through `MoorLimit`. |

## What is deliberately not here

No shielded pool implementation, note format, commitment, nullifier set, owner construction, spend authorisation,
Private Send, Private Swap, batch execution, private fee collection, production verifier or trusted setup. Curve, hash and proof
system are not chosen (ADR-0005), and the Private Send fee has no admissible collection path yet (ADR-0011).

No contract has an owner, admin, pause, freeze, seize, withdraw-only switch, upgrade path or token recovery function
(ADR-0002, master spec Part II section 5). `test/NoPrivilegedPowers.t.sol` probes for those selectors and fuzzes
arbitrary calls against the ledger, registry and allowlist. `scripts/export-abis.mjs` also fails if a deployable
contract gains a state-changing function that is not on its reviewed list (today `VerifierRegistry.register` and the
relayer's own calls on `RelayerRegistry`).

## Open decisions these prototypes depend on

- **Parameter changes.** Adding an asset or a verifier is a parameter change, and the process for one (who proposes,
  who approves, notice period, how it is announced) is not decided. Until it is, the allowlist is constructor-only
  and a non-local verifier registry should be deployed without a registrar.
- **Identifier encoding.** `crypto_version` and `circuit_id` are opaque `bytes32` values on chain. How the
  off-chain labels used in `@moor/crypto` map to them is not fixed.
- **Batch claims.** ADR-0002 also requires `claims <= output recorded for open batches`. That needs batch logic,
  which is not built; the ledger enforces the weaker `claims <= backed` on every change.
- **Pinning.** A pool must copy each verifier address it accepts at its own construction and never resolve it from
  the registry at proof time.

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
1,000 fuzz runs per test.

## Local chain

```sh
anvil                                                 # terminal 1: chain id 31337 on 127.0.0.1:8545
cd packages/contracts
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
  --private-key <one of the test keys anvil prints>   # terminal 2
```

Anvil's printed keys are public test keys for the local chain only. Never put a real key in a command, a file or an
environment variable committed to this repository.

Optional local settings (addresses only):

| Variable | Effect | Default |
|---|---|---|
| `MOOR_LOCAL_ASSETS` | Comma-separated token addresses for the allowlist | empty list |
| `MOOR_LOCAL_VERIFIER_REGISTRAR` | Address allowed to append verifiers | none (registry is final) |

The script reverts with `NotLocalChain(chainId)` on any other chain. Network notes, including the Robinhood Chain
placeholders, are in [docs/networks.md](docs/networks.md).
