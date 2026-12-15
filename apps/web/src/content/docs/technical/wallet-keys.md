---
title: Wallet keys
description: How one wallet signature becomes your MOOR keys, and what that means for backup and phishing.
slug: technical/wallet-keys
group: Technical
order: 12
updated: 2026-12-15
---

# Wallet keys

MOOR has no separate seed phrase. Your keys come from your normal wallet.

## How the keys are made

1. When you unlock, the app asks your wallet to sign a message called "MOOR account key". In the wallet it reads "MOOR account key v1". It is not a transaction and costs nothing.
2. The app asks for the signature twice and checks that both match. A wallet that signs the same message differently each time cannot be used, because the keys would change.
3. The app turns the signature into the keys that can see and spend your private balance.

Each chain has its own message and its own keys, so you sign once per chain and each chain has its own MOOR addresses. On a given chain, the same wallet always gives the same keys, so you can unlock from any browser.

## Where the keys live

- In the page's memory only. They are never written to storage and never sent anywhere.
- They are dropped when you lock the app, close the tab, or when auto-lock runs, after 15 minutes by default.
- The local cache of your notes is encrypted with a key derived from your viewing keys. Someone who copies the database without your keys sees only ciphertext.

## What follows

- **Losing your wallet means losing your private balance.** Back up your wallet properly. There is no other recovery.
- **The signature is as powerful as the keys.** Anyone who gets it can see and spend your private balance on that chain. Only sign it in the MOOR app. A phishing site that asks for it is trying to steal from you.
- **Nobody from MOOR will ever ask for it.** Not for support, not for any other reason.
