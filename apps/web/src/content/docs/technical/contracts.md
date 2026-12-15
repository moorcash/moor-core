---
title: Contracts
description: The Pool, the per-token Vaults, and how a token-holder vote is the only way to upgrade them.
slug: technical/contracts
group: Technical
order: 10
updated: 2026-12-15
---

# Contracts

On each chain MOOR deploys one Pool and one Vault per token. None of them has an owner or an admin. Each sits behind an upgradeable proxy, and only the MOOR governance contract can upgrade it (see [Upgrades](#upgrades)).

## Pool

The Pool checks proofs and keeps the record of notes: which notes exist and which have been spent. It holds no money. One Pool serves every Vault on its chain.

## Vaults

Each Vault holds one token, and only its Pool can move it. Keeping tokens apart means a bug in one token, or a freeze by its issuer, does not reach the others.

- **Per-deposit cap.** Each Vault rejects a single deposit above a limit set at deployment. On Robinhood Chain the limit is the largest amount a note can hold, so in practice there is none.
- **Fees kept apart.** MOOR fees collect in the Vault, counted apart from user funds. Anyone can call a sweep that sends them to one fixed address. If an issuer freezes that address, only the sweep stops; withdrawals keep working.
- **Refund cap.** Each deployment fixes the most native coin a withdrawal can carry as a refund. It can be zero.

## Private Swap

A Private Swap goes through one Uniswap router, set for each chain when MOOR is deployed there. The Vault calls the router directly in the same transaction, so the swap is instant. Pointing it at another venue would take an upgrade.

## What nobody can do

There is no pause, no freeze and no seizure. Through the contracts as deployed, nobody can:

- move, block or recover anyone's funds;
- change the fee rates or the fee address;
- block an address from using the contracts.

## Upgrades

The Pool, every Vault, the relayer registry and the relay router can be upgraded, which replaces their code while keeping their addresses and balances. One contract holds that right: the MOOR governance contract. No person, team or multisig holds it.

The governance contract acts only on a proposal that MOOR token holders voted for:

- **Voting power is locked tokens.** Holders lock MOOR in the governance contract to vote. Tokens behind a vote stay locked until that vote ends, so the same tokens cannot vote twice and borrowed tokens cannot vote and be returned in one transaction.
- **Proposing** needs 1% of the token supply locked by the proposer.
- **Voting** lasts 7 days. A proposal passes if more tokens vote for it than against it and at least 10% of the supply votes.
- **Waiting.** A passed proposal waits 14 days before anyone can apply it. If you disagree, withdraw during that time.

Before the MOOR token exists, the governance contract has no token and accepts no proposal, so nobody can upgrade anything. The deployer can set the token address once. After that, only a passed proposal can change the token or these voting rules.

An upgrade can change anything in these contracts, including the code that holds funds. If one holder or a group gathered enough tokens to pass a proposal, they could replace that code with code that takes funds once the 14 days pass. Bugs can be fixed in place the same way, through a vote and the same wait; nobody can pause the contracts while that happens.

## Where the code is

The contracts, the circuit and the app are developed in the open at https://github.com/moorcash under the GNU General Public License, version 3. Contract addresses will be published there before any deployment is announced.
