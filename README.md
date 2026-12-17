# MOOR

**The privacy layer for onchain finance.** Private by default, verifiable by design.

MOOR is a multi-chain privacy protocol for onchain finance. It lets people hold, send, pay and swap digital assets
without publishing their whole financial history. This repository, `moorcash/moor-core`, holds all of MOOR's
production code: the backend, the smart contracts, the SDK, the wallet integrations, the cryptography interfaces
and the web app.

> **Status: experimental, not reviewed.** The contracts, the `JoinSplit(32, 24)` circuit and the wallet library are
> real, and the circuit's keys come from the completed public [trusted setup](https://github.com/moorcash/moor-ceremony).
> Nothing has had an independent security review and no MOOR contract is deployed on a main network yet. Use it at
> your own risk. See [What is real and what is not](#what-is-real-and-what-is-not).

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

The app offers four actions on a private balance, all through one shielded pool per chain and one circuit. EVM
chains come first, starting with Robinhood Chain.

| Action       | What it does                                                         | State                                   |
| ------------ | -------------------------------------------------------------------- | --------------------------------------- |
| Deposit      | Moves tokens from a wallet into the private balance                  | Works on the local test chain           |
| Private Send | Sends to a MOOR address without showing sender, recipient or amount  | Works on the local test chain           |
| Withdraw     | Moves tokens out to any 0x address                                   | Works on the local test chain           |
| Private Swap | Swaps one token for another inside the private balance, at any venue | Works on the local test chain and forks |

## Repository layout

A pnpm workspace orchestrated with Turborepo. Every package is written in strict TypeScript, except the contracts,
which use Solidity and Foundry.

```
apps/
  web/          Web app (Vite, React, TypeScript): the private balance, private only
  api/          Backend API (Node, Fastify, zod, pino)
packages/
  shared/       Domain types and zod schemas shared by web, api and sdk
  crypto/       Cryptography interfaces and their mock suite, not used by the app
  circuits/     Circom circuits (Groth16, BLS12-381) and the TypeScript Poseidon2 hash and Merkle tree
  shielded/     Shielded-pool client: keys, MOOR addresses, note encryption, scanning, transactions
  wallet/       Wallet adapters (EIP-1193 and mock) and client-side key management interfaces
  sdk/          Typed client for the API
  contracts/    Foundry project: Pool, vaults, swap adapter, relayer registry, governance, verifiers and tests
  config/       Shared TypeScript and lint presets
docs/
  architecture.md   Module boundaries and dependency rules
```

Dependency direction: apps depend on packages; `shared` depends on nothing internal; `crypto`, `wallet` and `sdk`
depend on `shared`; the API never imports `crypto` or `wallet`. ESLint enforces these rules. Details are in
[docs/architecture.md](docs/architecture.md).

`apps/web` is the MOOR app, moved here from the design prototype once its design was approved. It is private
only: deposit, Private Send to MOOR addresses, withdraw to a 0x wallet, Private Swap with an optional split
of the output to MOOR addresses, History, wallet balances and Settings, on Base, Robinhood Chain, Ethereum,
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
cp .env.example .env     # placeholders only; no real keys are needed to run locally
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

**Real:** the Pool and per-asset vaults, the swap adapter, the relayer registry and governance contracts with their
unit, fuzz and invariant tests; the `JoinSplit(32, 24)` circuit with its Poseidon2 hash, Merkle tree and Jubjub
spend authority; `JoinSplitVerifierV1`, generated from the final key of the public ceremony; the wallet library
(keys from a wallet signature, MOOR addresses, note encryption, scanning, transaction building, browser proving);
and the web app, whose private balance works end to end on the local test chain.

**Not live yet:** no Pool, registry or governance contract is deployed on a main network, so every real chain in the
app shows "Coming soon". Nothing has had an independent security review.

**Still a mock:** the `apps/api` backend and the `crypto` package. The API's records are marked `mock: true`, the
web app does not call it, and mock code labelled `MOCK_NOT_PRIVATE` refuses to run in a production build unless
`MOOR_ALLOW_MOCKS=true` is set on purpose.

What MOOR protects, what stays public and what you have to trust are written up in
[moor-docs](https://github.com/moorcash/moor-docs/blob/main/security.md).

## Fees

The Pool charges these fees on the amount entered, fee included, rounded to the nearest base unit with an exact half
rounded up. For a deposit, the amount entered is what the depositor sends:

| Action       | MOOR fee |
| ------------ | -------- |
| Deposit      | 0.15%    |
| Private Send | None     |
| Withdraw     | 0.15%    |
| Private Swap | 0.20%    |

A transaction can carry three separate charges, which are never merged:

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
- **Honest claims.** Code and docs state what is not live or not reviewed, and never claim privacy that the code
  and its tests do not show.

## Where the decisions live

How the protocol works and why it was built this way is written up in
[moor-docs](https://github.com/moorcash/moor-docs): the protocol pages, the main design decisions and the security
model. The code here is the source of truth; where the two disagree, the code wins.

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
