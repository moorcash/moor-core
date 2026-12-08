# MOOR

**The privacy layer for onchain finance.** Private by default, verifiable by design.

MOOR is a multi-chain privacy protocol for onchain finance. It lets people hold, send, pay and swap digital assets
without publishing their whole financial history. This repository, `moorcash/moor-core`, holds all of MOOR's
production code: the backend, the smart contracts, the SDK, the wallet integrations, the cryptography interfaces
and, once its design is approved, the web app.

> **Status: Phase A preview.** The app runs end to end on test data, but the cryptography behind it is a mock.
> Nothing in this repository provides real privacy yet, and no contract here is independently reviewed or deployed. Do not use it
> with real funds. See [What is real and what is not](#what-is-real-and-what-is-not).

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

| Product | What it does | Phase A state |
|---|---|---|
| Private Wallet | Private balances, deposit into and withdraw from the shielded pool, receive | Domain types and mock adapters; UI pending design approval |
| Private Payments | Private send and payment requests | Fee computed; collection not available; UI pending design approval |
| Private Exchange | Swaps executed in batches through existing Uniswap liquidity | Domain types only; UI pending design approval |
| Private Trading | Positions and strategies such as limit and scheduled swaps | Not part of the MVP |

## Repository layout

A pnpm workspace orchestrated with Turborepo. Every package is written in strict TypeScript, except the contracts,
which use Solidity and Foundry.

```
apps/
  web/          Web app placeholder (Vite, React, TypeScript); UI pending design approval
  api/          Backend API (Node, Fastify, zod, pino)
packages/
  shared/       Domain types and zod schemas shared by web, api and sdk
  crypto/       Replaceable cryptography interfaces and the mock suite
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

The public website, the web app interface and the design system are being designed separately. `apps/web` stays an
unstyled placeholder until that design is approved.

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
pnpm dev                 # starts the API and the web placeholder together
```

The API listens on <http://127.0.0.1:8787> (`/health`, `/ready`, `/metrics`, `/openapi.json`, and the `/v1/*`
routes) and runs on in-memory test storage. The web placeholder runs on <http://localhost:5173> and only shows
whether the API is reachable. Ports and origins come from `.env` (see `.env.example`). The `.env` copy also sets
`MOOR_BUILD_TARGET=preview`: without it the API treats the build as production and refuses to start on its mock
components.

To run one side on its own: `pnpm --filter @moor/api dev` or `pnpm --filter @moor/web dev`.

For contract work, run a local chain in a separate terminal:

```bash
anvil                    # local EVM chain, chain id 31337
```

The deployment script in `packages/contracts` refuses to run on any chain other than the local one.

## Testing

```bash
pnpm lint                # ESLint across the workspace
pnpm typecheck           # TypeScript, strict mode
pnpm test                # unit and integration tests (Vitest), including SDK-against-API tests
pnpm test:e2e            # end-to-end smoke test in Chromium (Playwright)
pnpm contracts:test      # Foundry unit, fuzz and invariant tests
pnpm check               # format check, lint, typecheck, test and build in one go
```

`pnpm test:e2e` builds and starts the API on <http://127.0.0.1:8787> and a preview of the web placeholder on
<http://127.0.0.1:4173>, then checks that the page loads and reports the live API as reachable. Install the browser
once with `pnpm --filter @moor/web exec playwright install chromium`. Locally, servers already running on those
ports are reused.

For the contracts, `pnpm --filter @moor/contracts run abi:check` fails if the typed ABIs in
`packages/contracts/src/index.ts` are stale or a deployable contract gained an unreviewed state-changing function.

CI runs the same checks on every push and pull request, plus CodeQL, a dependency review, a production
dependency check and a secret scan.

## Building

```bash
pnpm build               # bundles the API (apps/api/dist) and the web placeholder (apps/web/dist)
pnpm contracts:build     # compiles the contracts
```

## What is real and what is not

Phase A builds the software around the protocol so that product, backend and infrastructure work can move while
the cryptographic decisions are still open. Those decisions are tracked in the documentation repository and are
not made here.

**Real in Phase A:** the API with validation, logging, request ids and structured errors, the domain types and
schemas, the typed SDK, the wallet adapter architecture, the cryptography interfaces, the CI pipeline, and the
prototype contracts with their tests. The web app interface waits for design approval.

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

| Action | MOOR protocol fee |
|---|---|
| Private Swap | 0.20% |
| Private Send / Transfer | 0.10% |
| Private Receive | 0% |
| Deposit | 0% |
| Withdraw | 0% |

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
