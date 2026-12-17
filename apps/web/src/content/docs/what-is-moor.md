---
title: What is MOOR
description: A private balance next to your normal wallet, run by contracts nobody controls.
slug: what-is-moor
group:
order: 2
updated: 2026-12-15
---

# What is MOOR

On a public blockchain, everyone can see what your wallet holds and everyone you pay. MOOR adds a private balance that sits next to your wallet. Funds inside it can move between MOOR users without the chain showing who paid whom or how much.

## How it fits together

- **The pool.** On each chain, MOOR keeps a shared pool of funds in smart contracts. Inside the pool, balances are notes: encrypted records that only their owner can read.
- **Proofs.** To spend a note, your browser builds a zero-knowledge proof that you own it and have not spent it before. The contract checks the proof without learning which note it was.
- **Your keys.** Your private balance is opened by your normal wallet. You sign a message once per chain, and the app turns that signature into your MOOR keys. Nothing extra to back up.
- **Relayers.** Independent operators can send your private transactions for you, so your own wallet does not appear as the sender.

## What you can do

- **Deposit** tokens from your wallet into your private balance. 0.15% MOOR fee.
- **Receive** to a fresh MOOR address whenever you ask for one.
- **Private Send** to another MOOR address. No MOOR fee. Recipient and amount stay hidden; so does the sender when a relayer sends it.
- **Private Swap** one token for another inside your private balance, through Uniswap. 0.20% MOOR fee.
- **Withdraw** to any wallet, your own included. 0.15% MOOR fee.

The app offers private features only. There is no public trading mode.

## What MOOR is not

- **Not a custodian.** MOOR never holds your funds or your keys. The contracts have no owner and no admin; only a vote of MOOR token holders can upgrade them, after a 7-day wait.
- **Not a relayer operator.** MOOR runs no relayer and takes no share of relayer fees.
- **Not a bridge.** Each chain has its own pool. Funds do not move between chains inside MOOR.
- **Not a promise of anonymity.** MOOR hides some links between transactions, not all of them. See [How privacy works](/docs/how-privacy-works).

## Where things stand

MOOR is in development. Nothing is deployed on a main network. It opens first on Robinhood Chain once the public [trusted setup ceremony](/ceremony) is done, before an independent cryptographic review. See [Supported chains](/docs/supported-chains) and [Security](/docs/security).
