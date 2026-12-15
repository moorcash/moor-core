---
title: Setup ceremony
description: What the trusted setup ceremony is, why it matters, and how to take part from your browser.
slug: ceremony
group:
order: 9
updated: 2026-12-15
---

# Setup ceremony

MOOR's proofs need a one-time setup for its circuit. Whoever makes that setup handles a secret that could forge
proofs, so it is split across many people: each one adds their own randomness and throws it away. The setup has two
phases, and the keys are safe as long as each phase had at least one person who was honest and destroyed what they
added. Both phases include contributors from outside MOOR.

The circuit is final, and the ceremony is public. Anyone can join, under a name or anonymously.

## Taking part

You need a computer with a current browser and about 100 MB to download. It takes a few minutes.

1. Open [/ceremony](/ceremony) and join the queue. You can name yourself or stay anonymous.
2. When your turn comes, the page downloads the latest key, adds randomness generated in your browser, and uploads
   the new key. The randomness never leaves the page.
3. The page shows your contribution hash. Post it somewhere you control, such as a social account or a signed
   message, so you can check later that your contribution is in the final keys.
4. Close the tab. The randomness is gone with it.

A turn lasts 15 minutes. If your upload does not arrive in time, the next person goes and you can join again.

The first phase runs from the command line rather than the browser, before the browser phase opens. Its steps are in
the public [ceremony repository](https://github.com/moorcash/moor-ceremony).

## What is published

Every accepted contribution, in order, with its hash, the contributor's name or "anonymous", and the file's hash.
The coordinator checks each upload against the circuit before accepting it, and the checking code is public. It
cannot learn anyone's randomness; at most it could refuse or reorder contributions, which the published list shows.

The ceremony ends with a public random value from a future drand round, named before it is drawn, so nobody could
know it while contributing.

## Checking the result

Anyone can check the final keys with snarkjs, using the commands in the ceremony repository. Your own contribution
hash should appear in the transcript, in the place it was given.
