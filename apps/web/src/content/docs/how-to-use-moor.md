---
title: How to use MOOR
description: Unlock, deposit, receive, send, swap and withdraw, one step at a time.
slug: how-to-use-moor
group:
order: 3
updated: 2026-12-15
---

# How to use MOOR

> MOOR is not live yet. These steps describe the app as it is built today. Do not send real funds to anything that claims to be MOOR before an announcement at https://github.com/moorcash.

## What you need

- A browser wallet extension such as MetaMask, Rabby or Coinbase Wallet.
- Some of the chain's native coin (ETH, or BNB on BNB Chain) for gas.
- The tokens you want to make private.

## 1. Connect and unlock

Connect your wallet. To open your private balance, the wallet asks you to sign a message called "MOOR account key". In the wallet it reads "MOOR account key v1". This is not a transaction and costs nothing.

The app asks your wallet to sign it twice, to check that the wallet gives the same signature each time. Each chain has its own message and its own keys, so you sign once per chain. The same wallet always gives the same keys on a chain, so you can unlock from any browser.

Two things follow from this:

- Losing your wallet means losing your private balance. There is no separate recovery phrase.
- Only sign "MOOR account key" in the MOOR app. A site that gets that signature can see and spend your private balance on that chain.

More detail: [Wallet keys](/docs/technical/wallet-keys).

## 2. Deposit

Pick a token and an amount and confirm in your wallet. The MOOR fee is 0.15% of the amount, so the rest lands in your private balance; you also pay gas. Each token has a maximum per deposit, fixed when its vault was deployed.

A deposit is public: anyone can see your wallet address, the token and the amount.

## 3. Receive

Open Receive to get a MOOR address. It is long and starts with a short chain prefix. Give it to whoever is paying you. The app makes a fresh one whenever you ask, so you can give a different address to each person.

## 4. Private Send

Paste a MOOR address and an amount. The app builds a proof in your browser, which takes a few seconds. There is no MOOR fee. Who received it and how much stay hidden. Who sent it stays hidden too when a relayer sends it; send from your own wallet and that wallet is public.

## 5. Private Swap

Swap one token for another inside your private balance. The swap goes through a Uniswap router fixed for that chain. The token pair and the amounts are public; who swapped is not. The MOOR fee is 0.20%. Set price protection to limit how far the price may move before the swap fails.

Private Swap comes after Deposit, Private Send and Withdraw in the delivery plan.

## 6. Withdraw

Send funds from your private balance to any wallet, your own included. The MOOR fee is 0.15% of the amount you enter, and the recipient gets the rest. The receiving address, the token and the amount are public.

## Who sends your transaction

By default the app picks an independent relayer to send private transactions for you, so your wallet does not appear on chain. The relayer charges a fee in the native coin, so keep a little private ETH (or BNB) to pay it. You can turn this off in Settings and send from your own wallet instead. Your wallet then shows up as the sender.

If no relayer takes fees on that chain, or your private balance has too little native coin for the fee, the app sends from your own wallet and says so in the review before you confirm. Cancel if you don't want that. See [Relayers](/docs/relayers).

## Lock when you are done

Lock the app or close the tab to drop the keys from memory. Auto-lock does this after 15 minutes by default; you can change the time in Settings.
