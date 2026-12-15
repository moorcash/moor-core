---
title: Contracts
description: The Pool and the per-token Vaults, and why nobody can change them once deployed.
slug: technical/contracts
group: Technical
order: 10
updated: 2026-12-15
---

# Contracts

On each chain MOOR deploys one Pool and one Vault per token. None of them has an owner or an admin.

## Pool

The Pool checks proofs and keeps the record of notes: which notes exist and which have been spent. It holds no money. One Pool serves every Vault on its chain.

## Vaults

Each Vault holds one token, and only its Pool can move it. Keeping tokens apart means a bug in one token, or a freeze by its issuer, does not reach the others.

- **Per-deposit cap.** Each Vault rejects a single deposit above a limit fixed at deployment. On Robinhood Chain the limit is the largest amount a note can hold, so in practice there is none.
- **Fees kept apart.** MOOR fees collect in the Vault, counted apart from user funds. Anyone can call a sweep that sends them to one fixed address. If an issuer freezes that address, only the sweep stops; withdrawals keep working.
- **Refund cap.** Each deployment fixes the most native coin a withdrawal can carry as a refund. It can be zero.

## Private Swap

A Private Swap goes through one Uniswap router, fixed for each chain when MOOR is deployed there. The Vault calls the router directly in the same transaction, so the swap is instant. Nobody can point it at another venue later.

## What nobody can do

There is no pause, no freeze, no seizure and no upgrade. No contract has a function that lets anyone:

- change a deployed contract;
- block or recover anyone's funds;
- change the fee rates or the fee address;
- block an address from using the contracts.

A bug cannot be patched in place. A fix ships as a new deployment, and users move their funds over themselves. The old version keeps running.

## Where the code is

The contracts, the circuit and the app are developed in the open at https://github.com/moorcash under the GNU General Public License, version 3. Contract addresses will be published there before any deployment is announced.
