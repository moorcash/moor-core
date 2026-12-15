---
title: Cryptography
description: The proof system, hash and encryption MOOR uses, and what is still missing before real funds.
slug: technical/cryptography
group: Technical
order: 11
updated: 2026-12-15
---

# Cryptography

## Building blocks

- **Proofs:** Groth16 on the BLS12-381 curve, built in your browser. Your keys never leave your device to make a proof.
- **Hash:** Poseidon2.
- **Note encryption:** ChaCha20-Poly1305, with keys agreed over ristretto255.
- **Keys:** derived from your wallet's signature of the "MOOR account key" message. See [Wallet keys](/docs/technical/wallet-keys).

## Notes and proofs

Balances inside the pool are notes. When you spend notes, your browser proves that you own them, that they have not been spent before, and that the amounts going out match the amounts coming in. The contract checks the proof and records that the notes are spent, without learning which notes they were.

One circuit covers every action and every chain, with one verifying key. That keeps the system simple to review, and it also means a flaw in the circuit would affect every deployment.

## The trusted setup ceremony

Groth16 needs a one-time setup for each circuit. A setup is safe if at least one participant destroyed their secret. MOOR's launch setup has one participant, the team, so its safety rests on the team alone. It has not happened yet. See [Setup ceremony](/docs/ceremony).

## Before real funds

Neither the setup nor the independent cryptographic review has happened. Until both are done, treat every privacy and safety property on these pages as a design goal.

## Limits

The note encryption is not quantum-safe. Someone who records the chain today could read old notes if large quantum computers arrive.
