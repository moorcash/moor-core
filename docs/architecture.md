# Architecture

This document describes how `moor-core` is split into modules, which way dependencies may point, where the
cryptography boundary sits, and what is still a mock. Design decisions themselves live in a separate design
repository; this file only explains how the code follows them.

## Scope of this phase

Phase A builds the repository, infrastructure, backend foundation and the code that does not depend on the user
experience. The app's design and its move into this repository were approved, so `apps/web` now holds the
product screens, styled in its own stylesheet. The public website and the design system are still designed
separately; do not create a `packages/ui` package until they are approved.

The app follows ADR-0031: Private only, with no Public mode, mode switch, MoorSwap or MoorLimit, and no Avalanche.
On a chain without a deployed MOOR pool every screen stays visible, its primary button reads "Coming soon", and
nothing on screen is simulated. The
dev-only local test chain (`pnpm --filter @moor/web dev:chain`) is the one place its private balance works; it is
compiled out of production builds.

## Modules

| Module               | Role                                                                                                                                          | May depend on                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `packages/config`    | TypeScript and ESLint presets                                                                                                                 | nothing internal                    |
| `packages/shared`    | Domain types, zod schemas, fee schedule, mock policy                                                                                          | nothing internal                    |
| `packages/crypto`    | Cryptography interfaces, suite registry, `MOCK_NOT_PRIVATE` suite                                                                             | `shared`                            |
| `packages/circuits`  | Circom circuits (Poseidon2, Merkle membership) and their TypeScript reference; keys are test-only                                             | nothing internal                    |
| `packages/shielded`  | Shielded-pool client: keys from a wallet signature, MOOR addresses, note encryption, scanning, join-split transactions; UNSAFE test keys only | `circuits`, `contracts`             |
| `packages/wallet`    | Wallet adapters (EIP-1193, mock) and client-only key management interfaces                                                                    | `shared`                            |
| `packages/sdk`       | Typed, validated client for the API                                                                                                           | `shared`                            |
| `packages/contracts` | Foundry project: prototype contracts, tests, local-only deploy script                                                                         | nothing internal                    |
| `apps/api`           | Fastify HTTP API: validation, request ids, structured errors, health and readiness                                                            | `shared`                            |
| `apps/web`           | The MOOR app: private balance, Private Send, Private Swap, deposit and withdrawal (ADR-0031)                                                  | `shielded`, `circuits`, `contracts` |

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
ADR-0011). The exception is `packages/circuits`, which implements the hash instance and tree that ADR-0022 accepted
(Poseidon2 on BLS12-381, one depth-32 tree per chain) but is not wired into a crypto suite yet.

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
- the Postgres repositories in `apps/api` (`createPostgresRepositories`): real persistence, but of mock quotes,
  transactions and activity only, and gated for the reason given under "Provisional, open question" below. They
  also hold sign-in challenges and sessions, which are real, so wallet sign-in is gated with them for now;
- the mock auth provider (`apps/api/src/auth.ts`): accepts `MockSession <subject>` headers with no signature check
  and no expiry. It is off unless `AUTH_ALLOW_MOCK_SESSIONS=true`, and wallet sign-in stays on beside it;
- `MockGasEstimator` (`apps/api`): generated gas units and prices instead of chain estimates;
- the mock relayer directory (`apps/api`): fictional independent relayers with unreachable `.invalid` URLs.

The API's build target defaults to `production` when `MOOR_BUILD_TARGET` is unset, so a host that forgets the
variable refuses to start on mocks rather than running them silently. Local development, CI and the end-to-end
harness set `preview` explicitly.

Not built, by decision: the production shielded pool, note format, commitment, owner, nullifier, spend
authorization, private queries, Private Send end to end, fee collection, Private Swap end to end, batch execution,
production verifiers and the trusted setup ceremony.

## Fees

`packages/shared` holds the fixed protocol fee rates (Deposit 0.15%, Withdraw 0.15%, Private Swap 0.20%, Private
Send / Transfer and Receive 0%) and models a quote as three separate charges: network gas, relayer service fee and MOOR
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
- Every response carries `x-request-id`. Error responses share one shape: `{ error: { code, message, requestId } }`,
  with `code` from `API_ERROR_CODES` in `packages/shared`. `/openapi.json` lists, for every route, the statuses that
  shared hooks can produce as well as its own: `429` and `503` on `/v1` routes, `403`, `413` and `415` on POST
  routes, and `500` everywhere.
- Every response also carries `cache-control: no-store`, `x-content-type-options: nosniff`, a
  `content-security-policy` of `default-src 'none'; frame-ancestors 'none'`, `x-frame-options: DENY`,
  `referrer-policy: no-referrer` and a `permissions-policy` that turns off camera, microphone, geolocation and
  payment.
- `/health` is liveness; `/ready` checks the storage backend. `/openapi.json` describes the API. `/metrics` is a
  placeholder and is exempt from rate limiting like the probes; before any public deployment it must be restricted
  at the network edge or served on an internal listener.
- The in-memory rate limiter is per process and bounded: it tracks at most 10 000 clients and drops the oldest
  window when full. A multi-instance deployment needs a shared store behind the same `RateLimiter` interface.

### Storage

`STORAGE_DRIVER` picks the storage: `memory` (the default, and what the unit tests use) or `postgres`, which needs
`DATABASE_URL`. Both implement the same repository interfaces, and one contract test suite runs against both.

- Postgres holds `accounts` (one row per authenticated subject, nothing else about the caller), `auth_challenges`,
  `sessions`, `quotes`, `transactions` and `transaction_state_changes`. Schema changes are versioned migrations in
  `apps/api/src/storage/postgres/migrations`, applied with `pnpm db:migrate` (Kysely's migrator, which holds a lock
  so two runs cannot apply the same migration). The API refuses to start while one is pending and never runs DDL.
- The asset allowlist, the relayer directory and the gas figures are reviewed configuration in code, not tables:
  nothing writes them at runtime.
- The schema repeats the shared formats as `CHECK` constraints (ids, CAIP-2 chain ids, asset ids, lifecycle states,
  swap target asset), stores amounts as `numeric(78,0)` between 0 and 2^256 - 1 and never as floats, and ties
  history to its transaction with a foreign key on `(transaction id, owner)`. Rows are re-validated with the shared
  zod schemas when read, so a row changed outside the API cannot reach a client.
- A transaction and the history entry for its new state are written in one database transaction. A transition is a
  compare-and-set: `UPDATE ... WHERE id, owner, state, revision and updated_at still match`. Of two concurrent
  transitions from the same version exactly one updates a row; the other gets `409 TRANSITION_CONFLICT`. The
  activity feed is read from the same history table, so it cannot disagree with the record.
- Lists are newest first with opaque cursors (a transaction id, or `<transaction id>.<position>` for activity),
  resolved inside the caller's own records; an unknown or foreign cursor is `400 INVALID_CURSOR`.
- Every query is parameterised and scoped by owner. No column holds keys, seeds, notes, nullifiers, proofs,
  recipients, signatures or client IP addresses.
- The pool has a size limit, a statement timeout and a connect timeout. A connection the server drops is discarded
  and replaced. When the database is unreachable, `/ready` answers `503` and routes that need it answer
  `503 SERVICE_UNAVAILABLE` with `retry-after`, without connection details; both recover when the database returns.
  Shutdown (SIGTERM, SIGINT) stops accepting requests, lets in-flight ones finish, then drains the pool.
- The `pnpm db:*` scripts connect with `MIGRATION_DATABASE_URL` when it is set, else `DATABASE_URL`, and run without
  a statement timeout so a long migration can finish. `db:migrate down`, `db:seed` and `db:reset` drop or write data
  and refuse to run unless `MOOR_BUILD_TARGET=preview`.
- Least privilege is not set up yet: locally (embedded, Docker) and in CI the API, the migrations and the seed all
  use the server's superuser. A deployment needs two roles: one that owns the schema and runs migrations
  (`MIGRATION_DATABASE_URL`), and one for the API (`DATABASE_URL`) with `USAGE` on the schema,
  `SELECT, INSERT, UPDATE, DELETE` on the tables, `USAGE` on the sequences and `SELECT` on `kysely_migration` and
  `kysely_migration_lock` (the API checks for pending migrations at startup). It also needs a decided retention
  period for whatever the open question below allows the server to keep, and backups.

### What the API stores, and what it never stores

| Table                       | Holds                                                                                                        | Kept for                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts`                  | the subject: `evm:<lowercase address>` for a wallet, `<name>` for a mock session, and when it was first seen | a wallet account is deleted by the cleanup job once it has no session and no transaction; mock accounts stay; deleting one removes its sessions and records |
| `auth_challenges`           | nonce, address, chain id, domain, URI, issue and expiry times, when it was used                              | deleted by the cleanup job once used or expired                                                                                                             |
| `sessions`                  | SHA-256 of the token, subject, chain id, created, last seen, expiry and revocation time                      | deleted by the cleanup job once revoked, expired or idle                                                                                                    |
| `quotes`                    | the fee quote shown to the user (no owner)                                                                   | deleted by the next quote saved after it expires                                                                                                            |
| `transactions`              | mock lifecycle record: kind, state, chain, asset, amount, swap target, quote id                              | not decided (preview builds only)                                                                                                                           |
| `transaction_state_changes` | each state a transaction entered and when                                                                    | with its transaction                                                                                                                                        |

Never stored: private keys, seed phrases, viewing keys, notes, nullifiers, proofs, recipients, wallet signatures,
the SIWE message, the raw session token, IP addresses, user agents, ENS names or email addresses. Request logs keep
the request id, method, path without its query string (which can contain a transaction id, never an address) and
status; `cookie`, `set-cookie` and `authorization` headers are redacted. Logged errors keep only their name, message,
code and stack, so a Postgres error's `detail` (which can quote a row, such as an address) never reaches a log.

`sessions.last_seen_at` is per-address activity timing at one-minute resolution (finer with a short idle timeout).
It exists for the idle timeout and goes with the session. There is no route yet for a caller to erase their own
records; with wallet accounts and sessions removed by the cleanup job, what remains under an address is its mock
transaction history.

Address linkage: a wallet session ties a public address to the server-side records of that subject. With the mock
transaction history persisted, the database is a map from that address to the kind, asset, amount, timing and state
of each recorded action, and anyone who can read the database can read it. This is acceptable only for preview test
data; see the open question below before anything real is recorded this way. Lifecycle states past
`awaiting-signature` (`submitted`, `confirmed` and so on) are set by the caller in this phase; they do not reflect
anything observed on a chain.

### Wallet sign-in (EIP-4361)

The API identifies callers with Sign-In with Ethereum. The session proves control of a public address and nothing
more: no key, seed or note is ever requested, sent or stored, and the secret guard still rejects any field that
looks like one.

1. `POST /v1/auth/challenge` with `{ address, chainId }`. The chain must be in `SIWE_CHAIN_IDS` (by default the
   local chains in a preview build and the mainnet chains in a production build), and a mixed-case address must
   have a valid EIP-55 checksum. The server composes the whole message itself with viem's `createSiweMessage`:
   domain `SIWE_DOMAIN`, URI `SIWE_URI`, version 1, the chain, a fixed statement that says signing moves nothing, a
   random 96-character nonce, the issue time and an expiry `SIWE_CHALLENGE_TTL_MS` later (5 minutes). It stores the
   nonce with the address, chain, domain, URI and times, and returns `{ message, expiresAt }`. There is no
   per-address cap on open challenges: asking for one needs no proof, so such a cap would let anyone lock an address
   out of sign-in. The per-client sign-in rate limit bounds the table instead.
2. The wallet signs the message (`personal_sign`). Only the signature travels.
3. `POST /v1/auth/verify` with `{ message, signature }`. The server marks the nonce used in one conditional update
   (unused and unexpired, or nothing), so a nonce works once even under concurrent requests, and a failed attempt
   burns it too. It then rebuilds the message from the stored challenge and requires the text to match exactly, so a
   changed domain, URI, chain, address, version, time or statement fails; checks that the domain, URI and chain are
   still the configured ones; runs `validateSiweMessage` against the API clock; and recovers the signer with viem's
   `verifyMessage`. Every failure is the same `401 SIGN_IN_FAILED`; the reason goes to the log only.
4. On success the API creates a session and sets the cookie. A session cookie already present is revoked in the same
   database transaction, so signing in always rotates the token.
5. `GET /v1/auth/session` returns `{ address, chainId, expiresAt }`. `POST /v1/auth/logout` revokes the current
   session and clears the cookie. `POST /v1/auth/sessions/revoke-all` revokes every session of the address.

Sessions:

- The token is 32 random bytes (base64url). The database keeps only its SHA-256, so a database copy cannot be
  replayed as a cookie. The token is never logged; `cookie` and `set-cookie` headers are redacted.
- The cookie is `__Host-moor_session`: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`, no `Domain`, `Max-Age`
  equal to the session lifetime. `SESSION_COOKIE_SECURE=false` drops `Secure` and the `__Host-` prefix
  (`moor_session`); config refuses it outside a preview build on localhost.
- A session ends at its absolute expiry (`SESSION_TTL_MS`, 12 hours), after `SESSION_IDLE_TTL_MS` (30 minutes)
  without a request, or when revoked. `last_seen_at` is written at most once a minute, or every quarter of the idle
  timeout if that is shorter, so an active session is never judged idle between two writes.
- A background job (every 10 minutes) deletes challenges once they are used or expired and sessions once they are
  revoked, expired or idle: an ended record protects nothing, it would only keep sign-in times. It then deletes
  wallet accounts left with no session and no transaction. An advisory lock orders that cleanup against sign-ins and
  new transactions, so it never deletes an account that is gaining a row.
- The session subject is `evm:<lowercase address>`. Mock subjects cannot contain `:`, so a mock session can never
  act as a wallet. Every transaction and activity query is scoped by the subject, so a caller only ever sees its own
  records; another caller's id answers `404`.

Abuse and CSRF:

- The two public sign-in routes have their own limit (`AUTH_RATE_LIMIT_MAX` per `AUTH_RATE_LIMIT_WINDOW_MS`,
  10 a minute) on top of the general one.
- `SameSite=Strict` keeps the cookie off any request that starts on another site. In addition, a POST whose
  `Origin` is not in `CORS_ORIGINS`, or that carries the session cookie with no `Origin` at all, gets
  `403 CSRF_REJECTED`. Bodies must be JSON: the `text/plain` parser is removed, so an HTML form cannot produce a
  body any handler accepts. CORS allows credentials for the listed origins only, never `*`.
- Non-browser clients that use the cookie must send an `Origin` from `CORS_ORIGINS`.
- Probes (`/health`, `/ready`, `/metrics`) are neither rate-limited nor authenticated, so a session cookie on a probe
  never causes a database lookup, and a probe answers the same during a database outage with or without one.
- A production build refuses to start unless `SIWE_URI` and every `CORS_ORIGINS` entry are public `https` origins
  (the localhost defaults are for a preview), and its responses carry `Strict-Transport-Security`.

Same-site requirement: `SameSite=Strict` cookies only flow when the web app and the API are on the same site
(scheme and registrable domain; ports do not count). `localhost:5173` and `localhost:8787` qualify;
`localhost:5173` and `127.0.0.1:8787` do not, which is why `.env.example` points the web app at
`http://localhost:8787`. A deployment needs the web app and the API under one registrable domain (for example
`app.example` and `api.app.example`), with `SIWE_DOMAIN` and `SIWE_URI` set to the web app.

Smart-contract wallets: verification is offline ecrecover, which covers externally owned accounts only. ERC-1271
and ERC-6492 signatures need an RPC call to the wallet contract; the API makes none, so those signatures fail
closed with `401 SIGN_IN_FAILED`. Adding them means configuring an RPC per chain, which then learns every address
that signs in.

Privacy residual: the API learns that some client controls public address A and when it signs in, and the HTTP
layer sees the IP address and user agent of each request, so the operator could link A to an IP address and a
time pattern. Nothing stores the IP address, user agent or signature; the IP address is held in memory only, as a
rate-limit key (see Backend rules). Combined with the server-side history below, a wallet session turns the
history into a map from a public address to its mock activity; see the open question.

### Provisional, open question (ADR-0010)

`apps/api/src/modules/transactions` and `apps/api/src/modules/activity` keep a per-subject history on the server
(kind, asset, amount and state per transaction), and `GET /v1/transactions/:id` is a lookup for one transaction.
ADR-0010 asks that history work with secrets kept in environments the user controls, and that no third party learns
which transaction a user looks up. Whether a server-side history of this kind is compatible with that is not decided.

Until it is ruled on, these two modules are mock-only. The Postgres adapter stores them, but only in preview builds:
like the in-memory repositories it calls `assertMockAllowed`, so a production build refuses it, and every record it
holds is `mock: true`. Persisting them under a subject creates a durable map from that subject to the kind, asset,
amount, timing and state of each action, which is the kind of user-to-transaction mapping the master spec asks to
avoid recording; nothing past preview may rely on it. Their shape may still change or move to the client.

## Contracts

`packages/contracts` contains experimental contracts; use them at your own risk. No contract has an owner, admin
role, freeze, seize, pause or withdraw-only switch (ADR-0002), and `NoPrivilegedPowers.t.sol` probes for them. The
Pool, every Vault, `RelayerRegistry` and `RelayRouter` are UUPS proxies that only `Governance` can upgrade, after a
vote of MOOR holders who lock tokens to vote (0.1% of supply to propose, 5 days, 10% quorum) and a 7-day timelock; with
no token set, nobody can (ADR-0046). State lives in ERC-7201 namespaces checked by `scripts/check-storage-layout.mjs`.

- `Pool` and `Vault`: the shielded pool of a chain and one vault per asset (ADR-0025, ADR-0030). The pool checks
  proofs and keeps the tree and nullifiers; vaults hold funds and keep the ADR-0002 `backed` counter. Verifier, vault
  list, caps, router and wrapped native coin are set at initialization, with no setter. The vault invariants are
  fuzzed.
- `JoinSplitVerifier_UNSAFE_TEST_KEYS`: the generated Groth16 verifier with test keys, until the ceremony.
- `RelayerRegistry`: relayer URLs and stakes, no admin, an unstake delay set at initialization.
- `Governance`: the token-lock vote and timelock that alone can upgrade the four proxies (ADR-0046).
- `MoorSwap` and `MoorLimit`: public swaps and limit orders, parked by ADR-0031 (kept with their tests, not deployed).

The Phase A prototypes (backing ledger, asset allowlist, verifier and fee registries, the `IShieldedPool` and
`IVerifier` interfaces and their local deploy script) were removed on 2026-12-15; the pool never used them.
forge-std is pinned to a commit, not a tag (`packages/contracts/scripts/install-deps.mjs`).
