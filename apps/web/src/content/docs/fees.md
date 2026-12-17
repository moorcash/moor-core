---
title: Fees
description: The three kinds of cost in MOOR, who receives each one, and how they are worked out.
slug: fees
group:
order: 5
updated: 2026-12-15
---

# Fees

There are three kinds of cost in MOOR: the MOOR fee, the relayer fee and network gas. The app shows each one by name before you confirm.

## MOOR fee

| Action | MOOR fee |
|---|---|
| Deposit | 0.15% |
| Receive | None |
| Private Send to a MOOR address | None |
| Withdraw to any wallet, your own included | 0.15% |
| Private Swap | 0.20% |

- The fee is worked out on the amount you enter. For a deposit of 100 USDC, the fee is 0.15 USDC and 99.85 lands in your private balance. For a withdrawal of 100 USDC, the fee is 0.15 USDC and the recipient gets 99.85.
- It is rounded to the nearest smallest unit of the token, with an exact half rounded up.
- There is no maximum. A larger amount pays a proportionally larger fee.
- The rates are written into the contracts. Changing them takes a contract upgrade, which only a vote of MOOR token holders can approve, and it then waits 7 days before it takes effect.
- A Private Swap pays the 0.20% only. There is no extra 0.15% on the swap input.
- Fees stay in each token's vault, counted apart from user funds. Anyone can call a sweep that sends them to one fixed address. The current contracts cannot send them anywhere else; only an upgrade approved by a token-holder vote could.

## Relayer fee

If a relayer sends your transaction, it charges its own fee. Each relayer sets a fixed amount per transaction and publishes it. The app shows the fee in the review before you confirm.

- It is always paid in the chain's native coin (ETH, or BNB on BNB Chain) from your private balance, even when you move a token. To use a relayer you need a little private native coin.
- The relayer receives the whole fee. MOOR takes no share of it.
- If the relayer you were given fails and the next one charges more, the app asks you before using it.

Example: a relayed Private Send of 50 USDC with a relayer fee of 0.001 ETH. You pay no MOOR fee on the 50 USDC, and 0.001 ETH from your private balance goes to the relayer.

## Refund

The contracts support a refund on withdrawals: a small amount of native coin, taken from your private native-coin balance and sent with the withdrawal, so the receiving wallet can pay gas later. Each deployment fixes a cap per transaction, which can be zero. The refund is visible on chain. MOOR takes no fee on it.

## Network gas

If you send a transaction from your own wallet, you pay the chain's gas like any other transaction. MOOR does not collect or set gas. When a relayer sends it, the relayer pays the gas and covers it through its fee.
