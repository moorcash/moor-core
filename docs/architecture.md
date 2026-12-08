# Architecture

This document describes how `moor-core` is split into modules, which way dependencies may point, where the
cryptography boundary sits, and what is still a mock. Design decisions themselves live in the documentation
repository; this file only explains how the code follows them.

## Scope of this phase

Phase A builds the repository, infrastructure, backend foundation and the code that does not depend on the user
experience. The public website, the web app interface, the design system, motion and prototypes are designed
separately, and production frontend work starts only after that design is approved.

Until then `apps/web` is a deliberately unstyled placeholder: one page that says the UI is pending design approval
and calls the API health check. It exists so the workspace, the build and the end-to-end harness are in place. Do
not add product screens, styling or a component library to it, and do not create a `packages/ui` package, before
the design is approved.

## Modules

| Module | Role | May depend on |
|---|---|---|
| `packages/config` | TypeScript and ESLint presets | nothing internal |
| `packages/shared` | Domain types, zod schemas, fee schedule, mock policy | nothing internal |
| `packages/crypto` | Cryptography interfaces, suite registry, `MOCK_NOT_PRIVATE` suite | `shared` |
| `packages/wallet` | Wallet adapters (EIP-1193, mock) and client-only key management interfaces | `shared` |
| `packages/sdk` | Typed, validated client for the API | `shared` |
| `packages/contracts` | Foundry project: prototype contracts, tests, local-only deploy script | nothing internal |
| `apps/api` | Fastify HTTP API: validation, request ids, structured errors, health and readiness | `shared` |
| `apps/web` | Placeholder page; UI pending design approval | `sdk` |

`config` is a development dependency of every TypeScript package and is not listed above. `apps/api` also has `sdk`
as a development dependency: its integration tests run the app in-process and call it through the SDK, so the two
cannot drift apart.

## Dependency rules

1. Packages never import from apps.
2. `shared` imports nothing from the workspace. It holds types and schemas, not behaviour that needs a chain, a key
   or a network.
3. `crypto`, `wallet` and `sdk` depend only on `shared`, never on each other. Code that needs two of them belongs in
   an app.
4. `apps/api` must not import `crypto` or `wallet`. The backend never handles key material, so it has no use for
   either (ADR-0010).
5. Workspace packages ship TypeScript source (`exports` points at `src`). Apps bundle them at build time.
6. Chain code is EVM-generic. Chain specifics (ids, RPC URLs, token lists) come from configuration, so adding a
   second EVM chain does not change module code. Robinhood Chain is the first target; Solana comes in a later phase
   (ADR-0004).

## Cryptography boundary

`packages/crypto` defines interfaces only: hash, note codec, commitment, owner derivation, nullifier, spend
authorization, prover, verifier and a read-only shielded pool view. No curve, hash instance, note format, owner
construction or circuit is chosen in this repository; those decisions are open (ADR-0005, ADR-0009, ADR-0010,
ADR-0011).

- A `CryptoSuite` bundles one implementation of every primitive under a `crypto_version`, and lists the circuit ids
  it supports.
- Proofs carry their `(crypto_version, circuit_id)` pair. `CryptoSuiteRegistry` resolves suites and verifies proofs
  only through that pair; an unknown pair is an error, never a fallback.
- Replacing the mock with a real suite means registering a new version. Callers do not change.
- Secrets used for spend authorization and owner derivation stay on the client. The `KeyManager` interface in
  `packages/wallet` hands out opaque handles, never raw keys.
- `CryptoSuite` takes the spending secret and the detection secret as separate type parameters, so a scanning device
  can be given the detection secret without the spending key (ADR-0010: each device holds only the keys its role
  needs).
- `providesPrivacy` is typed `false` and `label` is `MOCK_NOT_PRIVATE` or `UNREVIEWED`. `CryptoSuiteRegistry`
  re-checks both at runtime and refuses any other suite, so nothing in this phase can claim privacy.

## What is mock

Everything below is labelled `MOCK_NOT_PRIVATE`, provides no privacy and calls `assertMockAllowed` at its entry
point, so it throws in a production build unless `MOOR_ALLOW_MOCKS=true` is set on purpose:

- the mock crypto suite (`@moor/crypto/mock`): predictable hashes, empty proofs, a verifier that accepts its own
  version;
- the mock shielded pool (`createMockShieldedPool` in `@moor/crypto/mock`): in-memory roots and spent nullifiers;
- the mock wallet adapter (`@moor/wallet`): a fixed test account with generated balances and history;
- `MemoryKeyManager` (`@moor/wallet`): keeps key handles in process memory, with no secure storage;
- the in-memory repositories in `apps/api`: storage that forgets everything on restart;
- the mock auth provider (`apps/api/src/auth.ts`): accepts `MockSession <subject>` headers with no signature check
  and no expiry. The real wallet-signature session is not designed yet; it must add expiry and revocation;
- `MockGasEstimator` (`apps/api`): generated gas units and prices instead of chain estimates;
- the mock relayer directory (`apps/api`): fictional independent relayers with unreachable `.invalid` URLs.

The API's build target defaults to `production` when `MOOR_BUILD_TARGET` is unset, so a host that forgets the
variable refuses to start on mocks rather than running them silently. Local development, CI and the end-to-end
harness set `preview` explicitly.

Not built, by decision: the production shielded pool, note format, commitment, owner, nullifier, spend
authorization, private queries, Private Send end to end, fee collection, Private Swap end to end, batch execution,
production verifiers and the trusted setup ceremony.

## Fees

`packages/shared` holds the fixed protocol fee rates (Private Swap 0.20%, Private Send / Transfer 0.10%, Receive,
Deposit and Withdraw 0%) and models a quote as three separate charges: network gas, relayer service fee and MOOR
protocol fee (ADR-0006). MOOR never pays, sponsors or refunds gas and runs no relayer.

Fee calculation and fee collection are separate decisions (ADR-0011). The protocol fee is computed and shown, but
its collection status is `not-available`: for Private Send no collection mechanism meets the privacy requirements
yet (blocked by ADR-0011), and swap collection waits on its own decision (F-15). Rounding is not decided:
`computeProtocolFee` uses `PROVISIONAL_FEE_ROUNDING` (floor) for previews and must not be used for settlement.

`feeQuoteSchema` rejects a quote whose protocol fee is not in the moved asset, does not equal the fixed rate applied
to the amount, or carries the wrong collection status or blocker for its kind.

## Backend rules

- No endpoint receives, stores or requests private keys, viewing keys or detection-capable secrets. A
  `preValidation` hook rejects JSON bodies and query strings with field names that look like key material, as a
  tripwire for client bugs. It uses the same `findSecretField` from `packages/shared` that the SDK and wallet run
  before sending, so client and server apply one rule.
- Every response carries `x-request-id`. Error responses share one shape: `{ error: { code, message, requestId } }`.
- Every response also carries `cache-control: no-store`, `x-content-type-options: nosniff`, a
  `content-security-policy` of `default-src 'none'; frame-ancestors 'none'`, `x-frame-options: DENY`,
  `referrer-policy: no-referrer` and a `permissions-policy` that turns off camera, microphone, geolocation and
  payment.
- `/health` is liveness; `/ready` checks the storage backend. `/openapi.json` describes the API. `/metrics` is a
  placeholder and is exempt from rate limiting like the probes; before any public deployment it must be restricted
  at the network edge or served on an internal listener.
- The in-memory rate limiter is per process and bounded: it tracks at most 10 000 clients and drops the oldest
  window when full. A multi-instance deployment needs a shared store behind the same `RateLimiter` interface.

### Provisional, open question (ADR-0010)

`apps/api/src/modules/transactions` and `apps/api/src/modules/activity` keep a per-subject history on the server
(kind, asset, amount and state per transaction), and `GET /v1/transactions/:id` is a lookup for one transaction.
ADR-0010 asks that history work with secrets kept in environments the user controls, and that no third party learns
which transaction a user looks up. Whether a server-side history of this kind is compatible with that is not decided.

Until it is ruled on, these two modules are mock-only: they run only on the in-memory repositories, which refuse a
production build. No Postgres or other persistent adapter will be built for them before the question is decided, and
their shape may change or move to the client.

## Contracts

`packages/contracts` contains prototypes only. None is independently reviewed or meant for deployment, and the deploy script
refuses any chain other than a local Anvil chain. No contract has an owner, admin role, freeze, seize, pause,
withdraw-only switch or upgrade path (ADR-0002), and `NoPrivilegedPowers.t.sol` probes for them.

- `ProtocolFeeSchedule` and `FeeScheduleRegistry`: the fixed fee rates as constants, readable onchain. No setters,
  no funds.
- `BackingLedger`: an abstract base for a future pool. It holds funds only through the contract that inherits it
  and keeps the ADR-0002 `backed` and `claims` counters, checked on every change. Its movers are internal, so only
  the inheriting pool can call them, and each one reverts unless the `nonReentrant` guard is active. Counters are
  keyed by the chain id recorded at deployment (`HOME_CHAIN_ID`), so a later chain-id change cannot strand funds.
  ADR-0005's per-version counters are met by one ledger-holding pool per `crypto_version`. No pool is built.
- `AssetAllowlist`: a list of plain ERC-20 assets fixed in the constructor, with no owner and no setter.
- `VerifierRegistry`: maps each `(crypto_version, circuit_id)` pair to one verifier, forever. Entries are never
  replaced or removed. An immutable `registrar` may append new pairs only. Who may hold that role is an open
  decision, so deployments pass `address(0)`, which makes the registry final; the local deploy script does the same
  unless a local registrar address is given. The registry holds no funds.
- `IShieldedPool` and `IVerifier`: interfaces only.

The ledger invariants are fuzzed with an independent model, including fee-on-transfer deposits, outflows after an
external balance cut, re-entrant token callbacks and chain-id switches, all of which must revert or leave the
counters unchanged. forge-std is pinned to a commit, not a tag (`packages/contracts/scripts/install-deps.mjs`).
