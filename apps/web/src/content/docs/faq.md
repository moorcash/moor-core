---
title: FAQ
description: Short answers to the questions people ask most.
slug: faq
group:
order: 10
updated: 2026-12-16
---

# FAQ

## Is MOOR live?

Not yet. Nothing is deployed on a main network. MOOR opens first on Robinhood Chain, for ETH, USDG and any token with a Uniswap pool there, once the [trusted setup ceremony](/ceremony) is done. It opens before an independent cryptographic review, so read [Security](/docs/security) first.

## Which chains will MOOR support?

Robinhood Chain first, then Base, Ethereum, Arbitrum, Optimism and BNB Chain. No chain counts as supported until its tests pass. See [Supported chains](/docs/supported-chains).

## Does MOOR hold my money?

No. Your funds sit in contracts that have no owner or admin. Nobody, MOOR included, can move or recover them through the contracts as they are. The contracts can be upgraded, but only by a vote of MOOR token holders followed by a 14-day wait, and nobody can upgrade them before the MOOR token exists. Some token issuers can freeze addresses, including a MOOR vault, and chain operators can delay or block transactions. See [Security](/docs/security).

## Does MOOR make me anonymous?

No tool can promise that. MOOR hides who sent to whom inside the pool, how much a Private Send was and which deposit a withdrawal came from. Deposits, withdrawals and swap amounts are public. How well the link stays hidden depends on how many people use the pool and on your habits. See [How privacy works](/docs/how-privacy-works).

## What does it cost?

Deposits and Private Sends to a MOOR address have no MOOR fee. Withdrawals cost 0.10% and Private Swaps 0.20%. A relayer, if you use one, charges its own fee in the native coin, and MOOR takes no share of it. See [Fees](/docs/fees).

## Why do I have to sign a message?

Your private balance's keys are derived from that signature, so there is nothing extra to back up and you can unlock from any browser with the same wallet. The message reads "MOOR account key v1". It is not a transaction and costs nothing. You sign once per chain. Only sign it in the MOOR app.

## What if I lose my wallet?

You lose your private balance too. There is no separate recovery phrase and nobody who can reset it. Back up your wallet.

## Can MOOR undo a transaction or get my funds back?

No. The contracts offer no way to reverse, freeze or recover anything. A token-holder vote could in principle replace the contracts' code, but that takes at least 21 days from proposal to effect and the current code has no such function.

## Does MOOR see my data?

No. MOOR runs no server that receives your data and uses no analytics or cookies. Your browser talks to blockchain nodes, a price feed and relayers run by others. See the [Privacy Policy](/privacy-policy).

## Why do I need ETH in my private balance to send USDC?

Relayers are paid in the chain's native coin. Keep a little private ETH (or BNB on BNB Chain), or send from your own wallet and pay gas there. If you have too little private native coin for the fee, the app sends from your own wallet and says so in the review, which makes your wallet the public sender.

## Can I move funds between chains inside MOOR?

No. Each chain has its own pool. Withdraw on one chain and deposit on the other; both steps are public.

## Can I prove my funds did not come from a hack?

Not today. Work on a way to show this without giving up your privacy has started, but nothing is built and the app does not offer it.

## Where is the source code, and how do I report a bug?

At https://github.com/moorcash. Report security bugs privately through the repository's Security tab, not in a public issue.
