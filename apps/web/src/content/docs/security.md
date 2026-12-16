---
title: Security
description: Where MOOR stands before real funds, what protects your money, and what MOOR depends on.
slug: security
group:
order: 8
updated: 2026-12-16
---

# Security

## Where things stand

MOOR is in development. Nothing is deployed on a main network yet.

- **The trusted setup ceremony.** Groth16 proofs need a one-time setup for MOOR's circuit. The circuit is final, and the setup is a public ceremony anyone can join at [/ceremony](/ceremony). The pool deploys with its result.
- **No independent review yet.** MOOR opens on Robinhood Chain before an independent cryptographic review of the circuit, the contracts and the wallet code. The review still happens, after launch. Until then, a flaw nobody has found could lose funds, and nobody can step in. Only put in what you can afford to lose.

The contracts and circuits have their own test suites, which do not replace a review.

## What protects your funds

- **No admin.** The contracts have no owner, no pause, no freeze and no seizure. Nobody, MOOR included, can touch the funds in them through the code as it is. A token issuer using its own freeze powers is the exception.
- **Upgrades go through a vote.** The Pool, the Vaults, the relayer registry and the relay router can be upgraded. Only the MOOR governance contract can do it, and only after MOOR token holders vote for it: holders lock tokens to vote, a proposal needs 0.1% of the supply locked behind it, the vote lasts 5 days, and it passes only if more tokens vote for than against and at least 10% of the supply votes. A passed upgrade then waits 7 days before anyone can apply it, so you have time to withdraw first.
- **Before the token, no upgrades.** Until the MOOR token exists and is set in the governance contract, nobody can propose anything, so nobody can upgrade anything. The deployer can set the token address once and has no other power.
- **What a vote could do.** An upgrade replaces the code that holds your funds. If one holder or a group gathered enough tokens to win a vote, they could replace that code with code that takes funds, after the 7-day wait. Watch for proposals and withdraw during the wait if you don't trust one.
- **Losses stay per token, mostly.** Each token's losses cannot exceed what that token's vault holds, and a bug in one token or a freeze by its issuer does not reach other tokens. A bug in the shared circuit or pool, though, could be used against every token on every chain. Nobody can pause the contracts, and a fix through a vote takes at least 12 days.
- **Fees go to one address.** MOOR fees sit in each vault apart from user funds, and the current contracts can only send them to one fixed address.
- **Any token can come in, honest or not.** Anyone can bring any token into MOOR, and its vault is created with no review. A token's contract can be written to charge fees on transfers, shrink balances, block addresses or simply be worthless, and its name can copy a famous one. Whatever it does stays inside that token's vault: it cannot reach ETH, USDG or any other token's funds. The app labels every token MOOR does not list with part of its address and warns before you move it.
- **A token few people hold hides you less.** Each token's holders form their own crowd. If only a handful of deposits and swaps have brought a token in, a deposit and a later withdrawal of it are easy to link. The app shows when a token's crowd is small.
- **Swaps use other people's markets as they are.** A Private Swap trades through Uniswap pools and launchpad curves that MOOR does not run. A thin pool or curve gives a bad price, a launchpad can tax early buyers or cap a buy, and a hooked pool runs its own code; your minimum stops the swap from filling below it, and whatever goes wrong stays with the tokens of that swap.
- **A route is code you choose.** A swap through a launchpad or a hooked pool runs a list of calls in a throwaway contract that holds only that swap's input. It cannot reach MOOR's vaults or anyone else's funds, but a wrong or hostile route can lose that input; the app builds routes only from contracts it has checked.

More detail: [Contracts](/docs/technical/contracts).

## Your keys

- Your MOOR keys come from your wallet's signature of the "MOOR account key" message. They stay in the page's memory and are never stored or sent.
- **Only sign that message in the MOOR app.** Anyone who has the signature can see and spend your private balance on that chain. A site that asks for it is trying to steal from you.
- If you lose your wallet, you lose your private balance. There is no other recovery.
- Auto-lock drops the keys from memory after 15 minutes by default. Lock by hand on a shared computer.

More detail: [Wallet keys](/docs/technical/wallet-keys).

## What MOOR depends on

- **Uniswap.** Private Swaps go through Uniswap's contracts on each chain. A flaw in them, or a pool that gives a bad price, affects the swaps that use it.
- **The chain.** Chain operators can delay or block transactions and upgrade their chains. On Robinhood Chain the sequencer screens transactions, and forcing a transaction in through the base layer is not a reliable way around it.
- **Token issuers.** USDC, USDT and some other tokens can freeze addresses, including a MOOR vault. Any token you add by address can do the same, or worse. Tokens bridged by a custodian, such as Binance-Peg tokens on BNB Chain, also depend on that custodian.
- **The cryptography.** Groth16 on BLS12-381, Poseidon2, ristretto255 and ChaCha20-Poly1305. The note encryption is not quantum-safe. See [Cryptography](/docs/technical/cryptography).
- **The ceremony.** The setup is safe if, in each of its two phases, at least one participant was honest and destroyed their secret.
- **Relayers and RPC nodes.** At least one honest relayer, or your own wallet, is needed to get transactions through.

## Check what you run

- Use the app from the official address announced at https://github.com/moorcash, or build it yourself from the source.
- Check that the contract addresses the app uses match the published ones.
- Your wallet should never be asked to sign "MOOR account key v1" on any other site.

## Reporting a vulnerability

Do not open a public issue for a security bug. Use private vulnerability reporting on the MOOR repositories at https://github.com/moorcash.
