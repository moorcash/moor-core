# Contributing to MOOR

Thanks for helping. This file covers how to set up, how to work, and the rules every change must keep.

## Setup

Requirements: Node.js 24 (`.nvmrc`), pnpm 11 (`corepack enable`), and Foundry for the contracts.

```bash
pnpm install
pnpm contracts:deps
cp .env.example .env
```

## Workflow

1. Branch from `main`. Keep each branch to one topic.
2. Make small, focused commits with messages in the imperative mood ("Add readiness probe").
3. Before pushing, run:

   ```bash
   pnpm check            # format, lint, typecheck, test, build
   pnpm contracts:test   # if contracts changed
   pnpm test:e2e         # if apps/web changed
   ```

4. Open a pull request and fill in the template. CI must be green before review.

## Rules every change keeps

- **No privacy claims without proof.** Do not describe anything as private unless it is implemented and tested.
- **Mocks are labelled.** Mock code is named `MOCK_NOT_PRIVATE`, calls `assertMockAllowed` at its entry point and
  refuses to run in a production build.
- **Open decisions stay open.** Do not pick a curve, hash instance, note format, owner construction or circuit.
  Add or change an interface in `packages/crypto` instead, keyed by `crypto_version` and circuit id.
- **No intervention powers.** No admin freeze, seize, pause, withdraw-only switch or backdoor in any contract or
  service.
- **Keys stay with the user.** The backend never receives, stores or requests private keys, viewing keys or
  detection-capable secrets.
- **Fees stay separate.** Network gas, relayer service fee and MOOR protocol fee are always three distinct charges.
  The fee rates are fixed and change only through a recorded decision.
- **UI waits for design approval.** `apps/web` stays a placeholder until the UX/UI design is approved.
- **No secrets in git.** Use `.env` (ignored). `.env.example` holds placeholders only.
- **English only** in code, comments, docs and commit messages.

Module boundaries and dependency rules are in [docs/architecture.md](docs/architecture.md).

## Licence

By contributing you agree that your contribution is licensed under GPL-3.0-only, the licence of this repository.
Every `package.json` declares `"license": "GPL-3.0-only"` and every Solidity file starts with
`// SPDX-License-Identifier: GPL-3.0-only`.
