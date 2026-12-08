# @moor/crypto

Replaceable cryptography interfaces for MOOR, plus a mock suite for Phase A.

Nothing in this package is real cryptography yet. The curve, hash instance, note format, owner construction,
nullifier, spend authorization and circuits are open decisions in the documentation repository, so the code only
defines interfaces and refuses to guess.

## How it is keyed

Every suite has a `CryptoVersion` (for example `mock-v0`) and declares the `CircuitId`s it supports. Proofs carry
the pair `(cryptoVersion, circuitId)`. `CryptoSuiteRegistry` resolves that exact pair and fails on an unknown one;
it never falls back to another suite. A real suite can therefore be added beside the mock without changing callers,
and anything stored can always be matched with the code that produced it.

## What each interface waits for

| Interface | Waits for | Notes |
| --- | --- | --- |
| `Hash` | NF-2 (hash instance and tag registry) | Also depends on NF-1, since the hash is chosen for the proof field. |
| `Prover`, `Verifier`, `Proof` | NF-1 (curve and proof stack, ADR-0005 Proposed) | No production verifier or ceremony exists. Circuits freeze only after CB-1 and the other gates in ADR-0011. |
| `NoteCodec`, `Commitment` | NF-1, NF-2, NF-3 | The note format may proceed on NF-1 to NF-4 (ADR-0011); NF-4 is no longer a dependency. |
| `OwnerDerivation` | NF-3 (owner, nullifier and spend authorization), ADR-0009 | Owner construction is open; the mock just hashes a seed. |
| `Nullifier` | NF-3 | |
| `SpendAuthorization` | NF-3, F-10 | Runs on the client only. |
| `NoteDetector` | ADR-0010 | Detection is local only: detection-capable secrets never leave the device and no MOOR service scans for a user. |
| `ShieldedPool` | NF-1 to NF-3, contracts | Read-only by design. No freeze, seize, pause, withdraw-only switch or admin method (ADR-0002). |
| Private Send fee slot | CB-1, blocked by ADR-0011 | Not modelled here. The fee is computed in `@moor/shared` with collection marked `not-available`. |

## The mock suite (`@moor/crypto/mock`)

- Labelled `MOCK_NOT_PRIVATE` everywhere: suite `label`, hash name, note bytes and proof bytes.
- `providesPrivacy` is `false`. Outputs are predictable, proofs prove nothing, signatures can be forged.
- `createMockCryptoSuite` and `createMockShieldedPool` throw `MockNotAllowedError` in a production build unless the
  caller passes `allowMocksInProduction: true` on purpose. That flag never makes a mock private.
- The backend must not import this package (enforced by ESLint): key material stays on the client (ADR-0010).
