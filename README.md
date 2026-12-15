# MOOR

**The privacy layer for onchain finance.** Private by default, verifiable by design.

MOOR is a multi-chain privacy protocol for onchain finance. It lets people hold, send, pay and swap digital assets
without publishing their whole financial history. This repository, `moorcash/moor-core`, holds all of MOOR's
production code: the backend, the smart contracts, the SDK, the wallet integrations, the cryptography interfaces
and the web app.

> **Status: Phase A preview.** The app runs end to end on test data, but the cryptography behind it is a mock.
> Nothing in this repository provides real privacy yet, and its contracts are experimental. Use them at your own risk.
> See [What is real and what is not](#what-is-real-and-what-is-not).

## Contents

- [Products](#products)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Running locally](#running-locally)
- [Testing](#testing)
- [Building](#building)
- [What is real and what is not](#what-is-real-and-what-is-not)
- [Fees](#fees)
- [Design rules the code follows](#design-rules-the-code-follows)
- [Where the decisions live](#where-the-decisions-live)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## Products

MOOR is organised around four product groups. The first MVP targets EVM chains, starting with Robinhood Chain;
Solana follows in a later phase.

| Product          | What it does                                                                | Phase A state                                                      |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Private Wallet   | Private balances, deposit into and withdraw from the shielded pool, receive | Domain types and mock adapters; UI pending design approval         |
| Private Payments | Private send and payment requests                                           | Fee computed; collection not available; UI pending design approval |
| Private Exchange | Swaps executed in batches through existing Uniswap liquidity                | Domain types only; UI pending design approval                      |
| Private Trading  | Positions and strategies such as limit and scheduled swaps                  | Not part of the MVP                                                |

## Repository layout

A pnpm workspace orchestrated with Turborepo. Every package is written in strict TypeScript, except the contracts,
which use Solidity and Foundry.

```
apps/
  web/          Web app (Vite, React, TypeScript): the private balance, Private only (ADR-0031)
  api/          Backend API (Node, Fastify, zod, pino)
packages/
  shared/       Domain types and zod schemas shared by web, api and sdk
  crypto/       Replaceable cryptography interfaces and the mock suite
  circuits/     Circom circuits (Groth16, BLS12-381) and the TypeScript Poseidon2 hash and Merkle tree
  shielded/     Shielded-pool client: keys, MOOR addresses, note encryption, scanning, transactions (UNSAFE test keys)
  wallet/       Wallet adapters (EIP-1193 and mock) and client-side key management interfaces
  sdk/          Typed client for the API
  contracts/    Foundry project: prototype contracts, tests and local deployment scripts
  config/       Shared TypeScript and lint presets
docs/
  architecture.md   Module boundaries and dependency rules
```

Dependency direction: apps depend on packages; `shared` depends on nothing internal; `crypto`, `wallet` and `sdk`
depend on `shared`; the API never imports `crypto` or `wallet`. ESLint enforces these rules. Details are in
[docs/architecture.md](docs/architecture.md).

`apps/web` is the MOOR app, moved here from the design prototype once the team approved its design. It is Private
only (ADR-0031): deposit, Private Send to MOOR addresses, withdraw to a 0x wallet, Private Swap with an optional split
of the output to MOOR addresses (ADR-0030), History, wallet balances and Settings, on Base, Robinhood Chain, Ethereum,
Arbitrum, Optimism and BNB Chain. No real chain has a MOOR pool yet, so on each one every screen stays visible and its
primary button reads "Coming soon". The app shows no sample balances, relayers or flows; the only working pool is the local test chain below.

### The local test chain (developers only)

```bash
pnpm --filter @moor/circuits sol:fixtures   # first time only: builds the UNSAFE join-split proving key (~15 min)
pnpm --filter @moor/web dev:chain [port]    # Anvil with a real Pool, mock USDC and DAI, a fixed-price test router
pnpm --filter @moor/web dev                 # then pick "Local test chain" in the network menu
```

`dev:chain` needs Foundry (`anvil`, `forge`) on the PATH. It writes `apps/web/.env.development.local` while it runs
and removes it when it stops. With `moor-relayer` checked out next to `moor-core` it also starts and registers a local
relayer, so private sends and swaps go through a real relayer. The dev app offers Anvil's public test accounts as a
test wallet. None of this reaches a production build: the local chain, the test wallet and the `/__moor` proving
file routes exist only under `vite dev`.

## Getting started

Prerequisites:

- Node.js 24 or newer (see `.nvmrc`)
- pnpm 11 (`corepack enable` picks up the version pinned in `package.json`)
- Foundry (`forge` and `anvil`) for the contracts: <https://book.getfoundry.sh/getting-started/installation>

Install:

```bash
git clone https://github.com/moorcash/moor-core.git
cd moor-core
pnpm install
pnpm contracts:deps      # fetches forge-std for the contracts package
cp .env.example .env     # placeholders only; no real keys are needed for Phase A
```

## Running locally

```bash
pnpm db:start            # first run: creates a local Postgres in .local/postgres, then starts it
pnpm db:migrate          # applies the schema migrations
pnpm db:seed             # optional: a few mock transactions for the development subjects
pnpm dev                 # starts the API and the web app together
```

The API listens on <http://localhost:8787> (`/health`, `/ready`, `/metrics`, `/openapi.json`, and the `/v1/*`
routes). With the `.env` copy it stores quotes, transactions and activity in Postgres (`STORAGE_DRIVER=postgres`);
set `STORAGE_DRIVER=memory` to run without a database on storage that forgets everything on restart. Both hold mock
data only. The web app runs on <http://localhost:5173>; it does not call the API. Ports and origins come from `.env` (see `.env.example`). The `.env` copy also sets
`MOOR_BUILD_TARGET=preview`: without it the API treats the build as production and refuses to start, both on its
mock components and on the localhost, plain-http web origins (a production build needs public `https` values for
`SIWE_DOMAIN`, `SIWE_URI` and `CORS_ORIGINS`).

To run one side on its own: `pnpm --filter @moor/api dev` or `pnpm --filter @moor/web dev`.

### Signing in

Callers sign in with their wallet (EIP-4361, Sign-In with Ethereum): `POST /v1/auth/challenge` returns a message,
the wallet signs it, and `POST /v1/auth/verify` sets an `HttpOnly` session cookie. The SDK wraps the flow in
`client.signIn({ address, chainId, signMessage })`; `getSession`, `logout` and `revokeAllSessions` cover the rest.
No key ever leaves the wallet. The cookie is `SameSite=Strict`, so the web app must reach the API on the same site:
use `http://localhost:8787`, not `127.0.0.1`, while the web app runs on `localhost:5173`. Only externally owned
accounts can sign in for now; smart-contract wallet signatures are refused. Details are in
[docs/architecture.md](docs/architecture.md#wallet-sign-in-eip-4361).

For quick local calls without a wallet, `AUTH_ALLOW_MOCK_SESSIONS=true` (set in `.env.example`, preview builds
only) also accepts `Authorization: MockSession <name>`, for example `MockSession alice` for the seeded data.

### Database

`pnpm db:start` runs a real Postgres 18 server from the `embedded-postgres` package, so no Docker is needed. It keeps
running in the background until `pnpm db:stop`. With Docker, `docker compose up -d` starts the same server from
`docker-compose.yml` instead; both read the password from `.env`, and `DATABASE_URL` must use it too.

```bash
pnpm db:status           # is the embedded server running, and which migrations are pending
pnpm db:migrate          # apply every pending migration (also `up` for one step, or `down` in a preview build)
pnpm db:seed             # add the development mock data; skips records that exist (preview builds only)
pnpm db:reset            # undo every migration, migrate again and seed (preview builds only)
pnpm db:stop             # stop the embedded server
```

What the database holds, what it never holds and how long rows are kept is listed in
[docs/architecture.md](docs/architecture.md#what-the-api-stores-and-what-it-never-stores). In short: the signed-in
address, hashed session tokens, short-lived sign-in challenges and quotes, and the mock transaction history; never
keys, seeds, notes, signatures, IP addresses or user agents. Challenges and sessions are deleted as soon as they stop
working, and a wallet account with no session and no transaction goes with them. A wallet session links the public address to that mock
history on the server, which is one reason the history is preview-only.

The `db:*` scripts connect with `MIGRATION_DATABASE_URL` when it is set, else `DATABASE_URL`. Locally and in CI both
are the server's superuser; a deployment should split them into a schema owner for migrations and a row-only role for
the API (the grants are listed in docs/architecture.md). The API never changes the schema itself: it refuses to start
while a migration is pending. Migrations live in
`apps/api/src/storage/postgres/migrations` and are never edited once applied; a change is a new migration.

For contract work, run a local chain in a separate terminal:

```bash
anvil                    # local EVM chain, chain id 31337
```

The deployment script in `packages/contracts` refuses to run on any chain other than the local one.

## Testing

```bash
pnpm lint                # ESLint across the workspace
pnpm typecheck           # TypeScript, strict mode
pnpm test                # unit and integration tests (Vitest), including Postgres and SDK-against-API tests
pnpm test:e2e            # end-to-end smoke test in Chromium (Playwright)
pnpm contracts:test      # Foundry unit, fuzz and invariant tests
pnpm check               # format check, lint, typecheck, test and build in one go
```

The Postgres tests run against a real server: an embedded one that the test run starts and deletes on its own, or
the server named by `TEST_DATABASE_URL` (CI uses a Postgres service container). Every test file gets its own
database, so runs never touch the development data.

`apps/api/test/sdk.end-to-end.test.ts` starts the API on a loopback port with Postgres storage and wallet sign-in
(mock sessions off), signs in with a throwaway viem account and calls every SDK method. It checks that each response
body is exactly what the shared schemas allow, that every record is marked `mock: true` and nothing claims an
onchain result, that another wallet cannot reach the user's records, and that `/openapi.json` documents every
status the API answered with.

`pnpm test:e2e` builds the web app as it ships and serves a preview on <http://127.0.0.1:4173>, then checks, at
desktop and phone width with every outside request blocked, that a chain without a pool says it is not available,
that there is no Public mode, and that the local test chain is not offered. Install the browser once with
`pnpm --filter @moor/web exec playwright install chromium`. Locally, a server already running on that port is reused.

For the contracts, `pnpm --filter @moor/contracts run abi:check` fails if the typed ABIs in
`packages/contracts/src/index.ts` are stale or a deployable contract gained an unreviewed state-changing function.

CI runs the same checks on every push and pull request, plus CodeQL, a dependency review, a production
dependency check and a secret scan. The test job gets a Postgres 18 service container (image pinned by digest, with a
health check); it applies the migrations, seeds, resets and checks status with the `db:*` scripts before
`pnpm test`, which then runs against that server through `TEST_DATABASE_URL`. The Playwright job runs the API on
memory storage and needs no database.

## Building

```bash
pnpm build               # bundles the API (apps/api/dist) and the web app (apps/web/dist)
pnpm contracts:build     # compiles the contracts
```

## What is real and what is not

Phase A builds the software around the protocol so that product, backend and infrastructure work can move while
the cryptographic decisions are still open. Those decisions are tracked in the documentation repository and are
not made here.

**Real in Phase A:** the API with validation, logging, request ids and structured errors, the domain types and
schemas, the typed SDK, the wallet adapter architecture, the cryptography interfaces, the CI pipeline, and the
prototype contracts with their tests, and the web app's screens. The web app's private balance works only on the
local test chain, on UNSAFE test keys.

**Mock in Phase A:** every cryptographic operation (proving, verifying, hashing, notes, commitments, owner
derivation, nullifiers, spend authorization), the shielded pool, chain data, balances, transaction history and
API storage. Mock code is labelled `MOCK_NOT_PRIVATE` and refuses to run in a production build unless
`MOOR_ALLOW_MOCKS=true` is set on purpose.

**Not built yet, by decision:**

- the production shielded pool, note format, commitment, owner, nullifier and spend authorization
  (they wait on the curve, the hash instance and an independent cryptographic review);
- private on-chain queries, which need their own data-access design;
- Private Send fee collection: no mechanism that meets the privacy requirements has been found yet, and this is
  recorded as an unresolved limit;
- Private Swap end to end and production batch execution;
- production verifiers and the trusted setup ceremony.

No privacy property is claimed until it has an implementation and tests that show it.

## Fees

Fee rates are fixed by the protocol:

| Action                  | MOOR protocol fee |
| ----------------------- | ----------------- |
| Private Swap            | 0.20%             |
| Private Send / Transfer | 0.10%             |
| Private Receive         | 0%                |
| Deposit                 | 0%                |
| Withdraw                | 0%                |

Every fee quote carries three separate charges, which are never merged:

1. **Network gas**, charged by the blockchain and paid by the user. MOOR never pays, advances, sponsors or refunds
   gas.
2. **Relayer service fee**, charged by an independent relayer if the user chooses one. It is not MOOR revenue, and
   MOOR runs no relayer.
3. **MOOR protocol fee**, the only MOOR revenue.

## Design rules the code follows

- **No intervention powers.** No contract or service can freeze, seize or pause user funds, and there is no
  withdraw-only switch or backdoor.
- **Keys stay with the user.** The backend never receives, stores or requests private keys, viewing keys or any
  secret that can detect a user's notes. The API rejects request bodies that look like they carry one.
- **Replaceable cryptography.** Every cryptographic component sits behind an interface keyed by `crypto_version`
  and circuit id, so the mock suite can be swapped for the production suite without touching the apps.
- **Honest claims.** Code and docs state what is a preview and what is not available, and never claim privacy that
  does not exist yet.

## Where the decisions live

Specifications, architecture decision records (ADRs), the threat model and research live in the documentation
repository. It is the source of truth for design decisions, and
code in this repository follows it. The records most relevant to this code:

- ADR-0002: per-asset, per-chain backing invariant; no freeze or withdraw-only switch
- ADR-0004: MVP is EVM only; Solana comes next
- ADR-0005: curve and proof stack (Groth16 on BLS12-381 is the preferred candidate, not final)
- ADR-0006: users pay network gas; relayers are independent
- ADR-0007: wallet privacy requirements
- ADR-0009: private address and owner model
- ADR-0010: detection keys, key control and private on-chain queries
- ADR-0011: Private Send fee collection limits

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. In short: work on a branch, keep commits
focused, run `pnpm check` and `pnpm contracts:test` before pushing, and never commit secrets. Configuration goes in
`.env` files that are ignored by git; `.env.example` lists the variables with placeholder values only.

## Security

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Do not open public issues for
security problems.

## License

MOOR is free software, licensed under the [GNU General Public License v3.0](LICENSE) (GPL-3.0-only). You may use,
study, share and modify it. If you distribute it or a modified version, you must release the source under the
same licence.
