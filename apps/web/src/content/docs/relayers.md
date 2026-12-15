---
title: Relayers
description: Who sends your private transaction to the chain, how the app picks one, and what they can see.
slug: relayers
group:
order: 6
updated: 2026-12-15
---

# Relayers

A relayer sends your private transaction to the chain for you and pays its gas. Because the relayer's address appears as the sender, your own wallet stays off the transaction.

MOOR runs no relayers. They are independent operators.

## How the app picks one

1. The app reads the relayer registry, a contract on Robinhood Chain that lists active relayers for every chain MOOR is on. To be listed, a relayer puts up a stake in the registry. On Robinhood Chain, relayers send through the registry's relay router, which burns a small part of that stake for every transaction they relay. If the app sees a relayer send around the router, it stops offering that relayer on your device.
2. It asks each listed relayer for its fee list. That request is the same for every visitor and carries nothing about you.
3. It keeps the relayers within a band of the cheapest fee, then draws one at random, weighted by stake.
4. Your browser builds the proof with that relayer's fee in it and sends the proof to the relayer.
5. The app checks the chain to confirm the transaction went through. It does not take the relayer's word for it.

If that relayer fails, the app tries the next one in the draw. If the next one charges more, the app shows you the old and the new fee and waits for you to agree.

You can also pin a relayer by hand in Settings.

## What a relayer can and cannot do

A relayer can:

- see your IP address and the transaction it sends;
- refuse to send it, or be offline;
- log what it sees.

A relayer cannot:

- spend your funds or change the amount or recipient, because the proof fixes them;
- charge more than the fee in the proof;
- read your private balance or your history.

## Paying a relayer

Relayer fees are paid in the chain's native coin from your private balance, even when you move a token. Keep a little private ETH (or BNB on BNB Chain) if you want to use relayers. The relayer gets the whole fee; MOOR takes no share of it. See [Fees](/docs/fees).

## Sending without a relayer

In Settings, under "Who sends private transactions", you can send from your own wallet instead. You pay gas directly and there is no relayer fee. The cost is privacy: your wallet address is public as the sender of that transaction.

If no relayer takes fees on that chain, or your private balance has too little native coin for the fee, the app sends from your own wallet and says so in the review before you confirm. Cancel if you don't want that. Your saved setting does not change, and the app goes back to a relayer once one is available and you have the native coin for its fee.

Sending from your own wallet always works. No relayer can stop you from using MOOR.

## Running a relayer

Anyone can run one. Register in the registry on Robinhood Chain with a stake, publish a fee list at `{your url}/fees` over https, and send the transactions you receive through the relay router, which burns part of your stake per transaction. A reference relayer and its API live in their own repository, apart from the app. If you run one, you are responsible for following the law that applies to you.
