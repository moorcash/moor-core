---
title: Security
description: Where MOOR stands before real funds, what protects your money, and what MOOR depends on.
slug: security
group:
order: 8
updated: 2026-12-15
---

# Security

## Where things stand

MOOR is in development. Nothing is deployed on a main network yet.

- **The setup is made by one person.** Groth16 proofs need a one-time setup for MOOR's circuit. The launch keys are made by one person, MOOR's team. Whoever kept that setup's secret could make false proofs and take funds from the pool, and nobody could tell. You have to trust the team destroyed it. See [Setup ceremony](/docs/ceremony).
- **No independent review yet.** MOOR opens on Robinhood Chain before an independent cryptographic review of the circuit, the contracts and the wallet code. The review still happens, after launch. Until then, a flaw nobody has found could lose funds, and nobody can step in. Only put in what you can afford to lose.

The contracts and circuits have their own test suites, which do not replace a review.

## What protects your funds

- **No admin.** The contracts have no owner, no pause, no freeze, no seizure and no upgrade. Nobody, MOOR included, can change a deployed contract or move funds through an admin function. The setup keys are a separate trust, described above. The one exception is a token issuer using its own freeze powers.
- **Fixes mean a new version.** A bug cannot be patched in place. A fix ships as a new deployment, and you move your funds over yourself. The old version keeps running.
- **Losses stay per token, mostly.** Each token's losses cannot exceed what that token's vault holds, and a bug in one token or a freeze by its issuer does not reach other tokens. A bug in the shared circuit or pool, though, could be used against every token on every chain. Nobody can step in.
- **Fees cannot be redirected.** MOOR fees sit in each vault apart from user funds and can only go to one fixed address.

More detail: [Contracts](/docs/technical/contracts).

## Your keys

- Your MOOR keys come from your wallet's signature of the "MOOR account key" message. They stay in the page's memory and are never stored or sent.
- **Only sign that message in the MOOR app.** Anyone who has the signature can see and spend your private balance on that chain. A site that asks for it is trying to steal from you.
- If you lose your wallet, you lose your private balance. There is no other recovery.
- Auto-lock drops the keys from memory after 15 minutes by default. Lock by hand on a shared computer.

More detail: [Wallet keys](/docs/technical/wallet-keys).

## What MOOR depends on

- **The chain.** Chain operators can delay or block transactions and upgrade their chains. On Robinhood Chain the sequencer screens transactions, and forcing a transaction in through the base layer is not a reliable way around it.
- **Token issuers.** USDC, USDT and some other tokens can freeze addresses, including a MOOR vault. Tokens bridged by a custodian, such as Binance-Peg tokens on BNB Chain, also depend on that custodian.
- **The cryptography.** Groth16 on BLS12-381, Poseidon2, ristretto255 and ChaCha20-Poly1305. The note encryption is not quantum-safe. See [Cryptography](/docs/technical/cryptography).
- **The team's setup.** The keys are safe only if the team destroyed the setup's secret.
- **Relayers and RPC nodes.** At least one honest relayer, or your own wallet, is needed to get transactions through.

## Check what you run

- Use the app from the official address announced at https://github.com/moorcash, or build it yourself from the source.
- Check that the contract addresses the app uses match the published ones.
- Your wallet should never be asked to sign "MOOR account key v1" on any other site.

## Reporting a vulnerability

Do not open a public issue for a security bug. Use private vulnerability reporting on the MOOR repositories at https://github.com/moorcash.
