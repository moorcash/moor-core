---
title: Contracts
description: The Pool, the per-token Vaults, the swap adapter, and how a token-holder vote is the only way to upgrade them.
slug: technical/contracts
group: Technical
order: 10
updated: 2026-12-16
---

# Contracts

On each chain MOOR deploys one Pool, one Vault per token and one swap adapter. None of them has an owner or an admin. Each sits behind an upgradeable proxy, and only the MOOR governance contract can upgrade it (see [Upgrades](#upgrades)).

## Pool

The Pool checks proofs and keeps the record of notes: which notes exist and which have been spent. It holds no money. One Pool serves every Vault on its chain.

## Vaults

Each Vault holds one token, and only its Pool can move it. Keeping tokens apart means a bug in one token, a token that cheats, or a freeze by its issuer does not reach the others.

- **Any token gets one.** A token with no Vault gets one the first time someone deposits it or swaps into it, created in that same transaction by a separate factory. Nobody approves it and there is no vote. Withdrawals and swaps out of a token never create one. The factory puts each Vault at an address you can compute in advance, so you can approve a deposit before the Vault exists.
- **Per-deposit cap.** A Vault created at deployment rejects a single deposit above a limit set then. A Vault created later has no limit beyond the largest amount a note can hold, and on Robinhood Chain neither does USDG's.
- **Amounts are measured.** A deposit counts only what actually arrived, so a token that takes a fee on transfer cannot be deposited. It can still arrive as a swap's output, which counts what came in.
- **Fees kept apart.** MOOR fees collect in the Vault, counted apart from user funds. Anyone can call a sweep that sends them to one fixed address. If an issuer freezes that address, only the sweep stops; withdrawals keep working.
- **Refund cap.** Each deployment fixes the most native coin a withdrawal can carry as a refund. It can be zero.

## Private Swap

A Private Swap goes through MOOR's swap adapter, set for each chain when MOOR is deployed there. The Vault hands it the input, and the adapter trades through the venues your route names, in the same transaction, so the swap is instant:

- **Uniswap v2, v3 and v4.** Each hop of a route can use a v2 pair, a v3 pool or a v4 pool, and one route can mix them. The adapter finds v2 and v3 pools through Uniswap's own factories and v4 pools by their key in Uniswap's pool manager.
- **Any other venue.** A route can also call any other contract: a launchpad's bonding curve for a token that has not graduated yet, or a v4 pool with a hook through Uniswap's own router. These calls run in a small contract the adapter creates for that one swap and never uses again. It gets exactly the swap's input, has no power over any MOOR contract, and may not call the swap's own vaults or the adapter. The app builds such routes for Pons, the largest launchpad on Robinhood Chain, and for tokens that graduated from it. Other venues need only a change in the app, not in the contracts.
- **Plain v4 hops skip hooks.** When a route names a v4 pool directly, the adapter uses only pools with no hook. A hooked pool is reached only through a route of calls, which your minimum bounds like every other route.
- **Your minimum holds.** The adapter checks what actually reached the output Vault against your minimum and reverts the whole swap below it. A pool that takes less than the full input also reverts the swap, so nothing is left behind in the adapter.
- **Quotes stay on chain.** The app prices routes by asking Uniswap's quoter contracts through your RPC, never a price service, which would see what you are about to trade.

## What nobody can do

There is no pause, no freeze and no seizure. Through the contracts as deployed, nobody can:

- move, block or recover anyone's funds;
- change the fee rates or the fee address;
- block an address from using the contracts.

## Upgrades

The Pool, every Vault, the swap adapter, the relayer registry and the relay router can be upgraded, which replaces their code while keeping their addresses and balances. One contract holds that right: the MOOR governance contract. No person, team or multisig holds it. All Vaults read their code from one shared beacon that the governance contract owns, so one vote upgrades every Vault at once, however many tokens have one.

The governance contract acts only on a proposal that MOOR token holders voted for:

- **Voting power is locked tokens.** Holders lock MOOR in the governance contract to vote. Tokens behind a vote stay locked until that vote ends, so the same tokens cannot vote twice and borrowed tokens cannot vote and be returned in one transaction.
- **Proposing** needs 0.1% of the token supply locked by the proposer. The proposer writes the title and the text. A proposal can carry up to 16 contract calls, or none: a proposal with no calls changes nothing and only records what holders think of it.
- **Voting** lasts 5 days. A proposal passes if more tokens vote for it than against it and at least 10% of the supply votes.
- **Comments.** A voter can add a comment of up to 1,000 bytes to a vote. It is public and stays on the chain for good.
- **Waiting.** A passed proposal waits 7 days before anyone can apply it. If you disagree, withdraw during that time.

Before the MOOR token exists, the governance contract has no token and accepts no proposal, so nobody can upgrade anything. The deployer can set the token address once. After that, only a passed proposal can change the token or these voting rules.

An upgrade can change anything in these contracts, including the code that holds funds. If one holder or a group gathered enough tokens to pass a proposal, they could replace that code with code that takes funds once the 7 days pass. Bugs can be fixed in place the same way, through a vote and the same wait; nobody can pause the contracts while that happens.

## Where the code is

The contracts, the circuit and the app are developed in the open at https://github.com/moorcash under the GNU General Public License, version 3. Contract addresses will be published there before any deployment is announced.
