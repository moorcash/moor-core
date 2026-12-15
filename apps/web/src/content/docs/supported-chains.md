---
title: Supported chains
description: The six EVM chains MOOR is planned for, the order they come in, and what differs between them.
slug: supported-chains
group:
order: 7
updated: 2026-12-15
---

# Supported chains

MOOR is planned for six EVM chains. None of them is supported yet: a chain counts as supported only after MOOR's tests pass on it.

## Order

1. **Robinhood Chain test network.** The first deployment, for testing. No real funds.
2. **Robinhood Chain.** The first main network: Deposit, Private Send and Withdraw, then Private Swap.
3. **Base, Ethereum, Arbitrum, Optimism and BNB Chain.** After an independent cryptographic review.

Real funds are not meant to go in on any chain before the trusted setup ceremony and the independent cryptographic review are done. See [Security](/docs/security).

## The chains

| Chain | Native coin | Default RPC in the app |
|---|---|---|
| Robinhood Chain | ETH | `rpc.mainnet.chain.robinhood.com` |
| Base | ETH | `mainnet.base.org` |
| Ethereum | ETH | `ethereum-rpc.publicnode.com` |
| Arbitrum | ETH | `arb1.arbitrum.io` |
| Optimism | ETH | `mainnet.optimism.io` |
| BNB Chain | BNB | `bsc-dataseed.bnbchain.org` |

You can replace any default RPC with your own `https://` node in Settings.

## One pool per chain

Each chain has its own pool, its own MOOR addresses and its own keys. Funds do not move between chains inside MOOR. To move value to another chain, withdraw on one chain and deposit on the other. Both steps are public.

Each new pool starts empty, so early users on a chain have less cover. See [How privacy works](/docs/how-privacy-works).

## The relayer registry

The list of relayers for every chain lives in one registry contract on Robinhood Chain. The app reads it from there whichever chain you use. See [Relayers](/docs/relayers).

## Chain powers

Every chain has operators with powers MOOR cannot override. On Robinhood Chain the operator screens transactions, can block or delay them, and can upgrade the chain without a waiting period. Other chains have their own sequencers, validators and upgrade rules. MOOR is only as available as the chain under it.
