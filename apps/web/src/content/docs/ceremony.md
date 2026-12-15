---
title: Setup ceremony
description: How MOOR's launch setup is made, by whom, and what you have to trust.
slug: ceremony
group:
order: 9
updated: 2026-12-15
---

# Setup ceremony

MOOR's proofs need a one-time setup for its circuit. Whoever makes the setup handles a secret that could forge
proofs. With several contributors, the keys are safe as long as one of them destroyed their part.

## Who makes the launch setup

MOOR's team makes the launch setup alone, on a machine the team controls. Nobody else contributes. If the
team kept the secret, they could make false proofs and take funds from the pool, and nobody could tell from the
chain. Using MOOR means trusting the team destroyed it.

The contracts still have no owner, admin, pause or upgrade. This trust is about the setup keys only.

## What is published

The setup has two phases: a general one sized for circuits up to 2^18 constraints, then one for MOOR's frozen
circuit. Each phase ends with a public random value from a drand round named before it is drawn.

The files, their hashes and the beacons go to the public
[ceremony repository](https://github.com/moorcash/moor-ceremony). Anyone can check with snarkjs that the final keys
belong to the frozen circuit and include the announced beacons. No check can show that the secret was destroyed.

Whether a public ceremony follows later, with a new pool on its keys, is not decided.
