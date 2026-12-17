---
title: How privacy works
description: What MOOR hides, what stays public, and the habits that decide how private you really are.
slug: how-privacy-works
group:
order: 4
updated: 2026-12-16
---

# How privacy works

MOOR keeps a shared pool of funds on each chain. Inside the pool, balances are notes that only their owner can read. When you spend a note, your browser makes a zero-knowledge proof that you own a valid note and have not spent it before. The contract checks the proof without learning which note it was.

## What is public

Anyone reading the chain can see:

- **Deposits:** the wallet that deposited, the token and the amount.
- **Withdrawals:** the receiving address, the token, the amount and the 0.15% fee.
- **Private Swaps:** the token pair, the amounts in and out, and the Uniswap pools the swap went through.
- **Every pool transaction:** that it used the MOOR pool, when, and the relayer's address and fee.
- **Self-sent transactions:** if you send from your own wallet instead of through a relayer, your wallet address.

## What is hidden

- Who sent to whom inside the pool.
- The amount of a Private Send.
- Which deposit a withdrawal or swap came from.
- Your private balance.

## What that means in practice

Your deposit and your withdrawal are both public. MOOR hides the connection between them, and that connection is only as hidden as the crowd you are in.

These habits weaken your privacy:

- **Withdrawing soon after depositing.** If few people used the pool in between, the link is easy to guess.
- **Matching amounts.** Depositing 1,234.56 USDC and withdrawing 1,233.33 a day later points straight back to you.
- **Withdrawing to the wallet you deposited from.** That joins the two ends for anyone watching.
- **Sending from your own wallet.** Without a relayer, your wallet is the public sender.
- **A new or small pool.** Each chain has its own pool, and each new deployment starts empty. Early users have less cover.
- **A token few people hold.** Your crowd is the people holding the same token. ETH and USDG have the most company; a token you added by address may have only you. If you are the only one who brought a token in, the next withdrawal of that token is plainly yours. The app shows how many deposits and swaps have brought each unlisted token in.

These help:

- Wait, and let other activity pass between deposit and withdrawal.
- Use round, common amounts.
- Withdraw to a fresh wallet.
- Use a relayer, and read the review: if the app has to send from your own wallet, it says so there.
- Use your own RPC node or a VPN. The node sees your IP address next to the transactions you send, even when a relayer sends them.

MOOR does not measure your privacy for you and does not promise anonymity. Treat it as a tool that removes some links, and assume that a determined observer with enough data can still guess some of them.

## Who can see what

| Party | Sees |
|---|---|
| Anyone on chain | Everything under "What is public" |
| The relayer you use | Your IP address and the transaction it sends for you. It cannot spend your funds or change where they go. |
| Your RPC node | Your IP address; your wallet address when the app reads your public balance; each private transaction you send, because the app checks it with the node before sending and then asks whether it landed. This holds even when a relayer sends it. |
| The person you pay | The amount and the memo of the note you sent them |
| MOOR | Nothing. MOOR runs no server that receives your data. The web host that serves the app sees your IP address and which files were requested. See the [Privacy Policy](/privacy-policy). |

## Before real funds

These privacy properties rely on a circuit that has not been through its trusted setup ceremony or an independent cryptographic review yet. Until both are done, treat them as design goals. The note encryption is not quantum-safe. See [Cryptography](/docs/technical/cryptography).
