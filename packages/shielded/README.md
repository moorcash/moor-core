# @moor/shielded

The client side of the MOOR shielded pool: keys from a wallet signature, MOOR addresses, note encryption, scanning
the pool, and building deposit, private send and withdrawal transactions with a Groth16 proof. It runs in the
browser and in Node; nothing in `src/` uses a Node API (`tsconfig.runtime.json` typechecks `src/` without Node's
types to keep it that way).

Experimental. Nothing here has had the independent cryptographic review that must happen before real funds
(ADR-0021 R1, ADR-0024). The only proving key that exists is the UNSAFE test key.

## Real and test-only

| Part                                                                       | Status                                                                                                                                                                     |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keys, addresses, note encryption, scanning, note selection, fees, calldata | The intended P1 implementation, following `p1-design-proposal.md` T2 to T4 and the ADRs below. Unreviewed.                                                                 |
| Proving                                                                    | Real snarkjs Groth16 proofs of `JoinSplit(32)`, but only against the **UNSAFE test key** (2^16 test powers of tau, no ceremony). Anyone can forge proofs against that key. |
| `JoinSplitVerifier_UNSAFE_TEST_KEYS` and any Pool deployed on it           | Test only: local Anvil and Base Sepolia. Must never hold value.                                                                                                            |
| `test/vectors.ts` signer                                                   | A throwaway key (the keccak hash of a public label) for known-answer vectors.                                                                                              |
| `MemoryStore`, `IndexedDbStore`                                            | In memory, and sealed records in IndexedDB. Schema 2 (ADR-0030) clears a schema 1 database and scans again: its notes used the old commitment, which no new pool can hold. |
| Relayer submission                                                         | `RelayClient` (src/relayer.ts): one relayer at a time, random within the 1.2x price band, failover. Tested against moor-relayer on a local chain only.                     |

## Files

| File                    | What it does                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `src/keys.ts`           | EIP-712 key-root message, signature checks, `m`, the account's spending and viewing keys, fresh diversified addresses                |
| `src/address.ts`        | MOOR address encoding: bech32m, `moor` / `moort`, F4Jumble, strict decoding                                                          |
| `src/f4jumble.ts`       | F4Jumble, checked against the standard test vectors                                                                                 |
| `src/group.ts`          | ristretto255 helpers: hash-to-group `g_d`, scalar reduction, canonical decoding                                                      |
| `src/encryption.ts`     | Note plaintext and ciphertext layout, ECDH + KDF + ChaCha20-Poly1305, trial decryption with the commitment re-checks, outgoing recovery |
| `src/scanner.ts`        | Follows a pool: tree mirror, trial decryption of every output, spent tracking, balances                                              |
| `src/store.ts`          | Storage interface and the in-memory store                                                                                            |
| `src/rpc.ts`            | JSON-RPC (viem) event source and the pool's deployment facts                                                                         |
| `src/tx.ts`             | `TransactionBuilder`: note selection, fees, fee lane, ExtData, ciphertexts, witness, proof, `Pool.transact` and `Pool.swap` calldata |
| `src/follow-up.ts`      | `payFollowUps`: pays a Private Swap's recipients that did not fit in its proof by private sends right after it                       |
| `src/follow-up-memo.ts` | The tag a follow-up send puts in its own change note's memo, so history can list it under its swap                                   |
| `src/proof.ts`          | `Prover` interface, the snarkjs prover, EIP-2537 proof encoding                                                                      |
| `src/submit.ts`         | Self-submission from the user's wallet (approval for token deposits, receipt check)                                                  |
| `src/relayer.ts`        | `RelayClient`: picks a relayer at random in the price band, proves with its fee, posts, polls, fails over                            |

It reuses `@moor/circuits` for every hash, key derivation, note commitment, nullifier, rho, ExtData and witness, and
`@moor/contracts` for the Pool ABI, so the client computes exactly what the circuit and the contract check.

## API

```ts
import {
  Scanner,
  MemoryStore,
  TransactionBuilder,
  deriveShieldedKeys,
  encodeAddress,
  evmChain,
  keyRootFromSignature,
  keyRootTypedData,
  newPaymentAddress,
  readPoolContext,
  rpcEventSource,
  snarkjsProver,
  verifyKeyRootSignatures,
  walletSubmitter,
} from '@moor/shielded';

// 1. Keys: the wallet signs the key-root message twice; both must match and recover to the connected account.
const typed = keyRootTypedData(chainId);
const signatures = [await wallet.signTypedData(typed), await wallet.signTypedData(typed)] as const;
await verifyKeyRootSignatures({ address, chainId, signatures });
const keys = deriveShieldedKeys(keyRootFromSignature(signatures[0]), evmChain(chainId));

// 2. A fresh address for each counterparty, request or deposit.
const myAddress = encodeAddress(newPaymentAddress(keys)); // moort1... (142 characters on testnets, 141 on Base)

// 3. Scan.
const pool = await readPoolContext(publicClient, poolAddress);
const scanner = await Scanner.open({
  keys,
  domain: pool.domain,
  source: rpcEventSource(publicClient, poolAddress),
  store: new MemoryStore(),
  startBlock: deploymentBlock,
});
await scanner.sync();
scanner.balances(); // Map<assetId, bigint> of unspent notes

// 4. Build, prove and submit.
const builder = new TransactionBuilder({
  keys,
  pool,
  scanner,
  prover: snarkjsProver({ wasm: wasmUrl, zkey: zkeyUrl }),
});
const submitter = walletSubmitter(walletClient, publicClient);
await submitter.submit(await builder.deposit({ token: usdc, amount: 1_000_000_000n }));
await submitter.submit(await builder.send({ to: 'moort1...', token: usdc, amount: 250_000_000n }));
await submitter.submit(
  await builder.withdraw({ recipient: '0x...', token: usdc, amount: 100_000_000n }),
);
```

`PreparedTransaction` carries the exact `to`, `data` and `value` of the `Pool.transact` (or `Pool.swap`) call, the token approval a
deposit needs, the ExtData, nullifiers, commitments, the notes spent and the fees, so an app can show the user what
they sign before anything is sent.

### Through a relayer

A private send or a withdrawal can go through a relayer instead, so the user's 0x address is not the sender. The
relayer HTTP API is `docs/api.md` in the moor-relayer repository; `RelayClient` speaks it. Give it the active relayers
the app reads from RelayerRegistry, each with its staked MOOR (`relayerInfo(address).staked`) and the fee document it
serves at `{url}/fees`:

```ts
import { RelayClient, poolReader } from '@moor/shielded';

const relay = new RelayClient({
  relayers, // [{ address, url, stake, feeByChain: { '84532': { '0xeeee...eeee': 200000000000000n } } }, ...]
  chainId,
  pool: poolReader(publicClient, poolAddress), // the app's own RPC: dry run first, then Pool.isSpent checks
  maxRelayerFee, // Pool.maxRelayerFee(); relayers quoting more are skipped
  onProgress: (event) => console.log(event.type), // preparing, sending, submitted, confirmed, failover
  confirmFeeIncrease: ({ previousFee, newFee, relayer }) => askUser(previousFee, newFee), // true to go on
});
const { txHash, relayer } = await relay.submit({
  prepare: (terms) =>
    builder.send({ to: 'moort1...', token: usdc, amount: 250_000_000n, relay: terms }),
  release: (tx) => builder.release(tx),
});
```

It sends to one relayer at a time, among those that quote the chain's native coin (the relayer fee is always native,
ADR-0022 D8). The order is drawn per transaction (ADR-0028, ADR-0029, `orderRelayers`): the band is every relayer whose
fee is at most `floor(cheapest * 12 / 10)` wei, which for whole-wei fees is exactly "at most 1.2 times the cheapest, 1.2
included". The first relayer is drawn from the band with probability proportional to its stake: a uniform integer below
the band's total stake, from `crypto.getRandomValues` with rejection sampling (`secureRandomBelow`; `randomBelow`
replaces it in tests), lands on the relayer whose share of the total holds it. All arithmetic is exact bigint. Failover
goes through the rest of the band drawn the same way without replacement, then through the relayers above the band from
the lowest fee up; a relayer outside the band is never first, whatever its stake. A relayer with no stake has weight 0:
it is tried only after every staked relayer in the band, and if no relayer in the band has stake the band is drawn
uniformly instead. A fresh draw per transaction keeps any wallet from being pinned to one relayer, but weighting by
stake sends more transactions to relayers that stake more, so a large staker sees a larger share of them; neither
effect has been measured.

The fee of the first relayer tried is the accepted fee. An app that shows that fee before the user accepts it draws
the order with `candidates()` and passes it to `submit(request, order)`, so the relayer it showed is the one tried
first. A failover relayer that charges the same or less is used
without asking. One that charges more is used only after `confirmFeeIncrease({ previousFee, newFee, relayer })`
resolves true, and its fee becomes the accepted fee. When the callback resolves false, throws, or is not given,
`submit` stops with `fee_increase_declined`; the notes are freed unless a relayer may still hold the transaction, and
if an earlier version already landed that is returned instead.

Before the first relayer sees the transaction it runs it with `eth_call` on the app's
RPC; a revert there is final. After that, no relayer answer ends the attempt: it moves to the next relayer when the
POST is not answered within `ackTimeoutMs` (8 s by default), on any error, when the job fails, or when the transaction
does not show up on chain within `confirmTimeoutMs`. A relayer's `confirmed` counts only once `Pool.isSpent` shows the
transaction's nullifiers spent on the app's own RPC, so a relayer cannot fake success to hold a transaction back.

The fee is bound in the proof, so `prepare` runs again when the next relayer's fee differs; with the same fee the same
proof is resent. Every new version must spend at least one note of each version a relayer was given, so at most one
lands; if proving again picks other notes, `submit` stops with `conflict` instead of risking a double payment. After a
failure the client checks the pool for each earlier version: one that landed through a relayer that accepted it is
the result, and one that landed through a relayer that never answered gives `unknown_outcome` (rescan, do not retry).
Relayer URLs must be https; `allowHttp: true` permits http to localhost and 127.0.0.1 for local testing. Deposits are
refused: they move the user's own funds and are sent from the user's wallet. Requests go out with `credentials: 'omit'` and no referrer;
the relayer still sees the user's IP address, which only Tor or a VPN hides.

## What the package implements, and where it comes from

**Key root (ADR-0012 D5, proposal T2, ADR-0024 C4).** EIP-712, domain `{ name: "MOOR", version: "1", chainId }`, type
`MoorAccountKey { string purpose; string notice }`, purpose `MOOR account key v1` and a notice that says it is not a
transaction. The signature must be 65 bytes with `s <= n/2`; `m = BLAKE2b-512(personal "MOOR_v1_SigSeed_", r || s)`.

**Keys (key-hierarchy.md 3.1, 3.2, 4.2).** `sk`, `ask`, `nk` and `ok` come from `@moor/circuits`
(`deriveAccountKey`, `deriveSpendingKey`, `ownerKey`). Viewing side: `vr = PRF("MOOR/v1/kdf/vr", sk)[0..32]`,
`ivk = PRF("MOOR/v1/kdf/ivk", vr)` reduced to a nonzero ristretto255 scalar, `ovk = PRF("MOOR/v1/kdf/ovk", vr)[0..32]`.

**Addresses (O4, ADR-0009, proposal T3).** `d` is 11 random bytes per address, `g_d = hash_to_ristretto255(DST
"MOOR/v1/gd", chain_family || chain_id (32 B BE) || d)`, `pk_d = [ivk] g_d`, `owner_d = H(MOOR/v1/owner-d; ok, d)`.
Encoding: `bech32m(hrp, F4Jumble(version 1 || chain_family || chain_tag (chain id, 4 B BE) || d || pk_d || owner_d (32 B
LE)))`, 81 bytes, 141 characters with `moor` (Base, 8453), 142 with `moort` (Base Sepolia 84532, Anvil 31337). Other
chains are refused. Decoding refuses uppercase, a bad checksum or padding, the wrong length, version, prefix or chain,
a non-canonical or identity `pk_d`, and `owner_d >= r`.

**Notes and encryption (proposal T3, key-hierarchy.md 5.4, layout L-full).**
Plaintext `version 2 || d 11 || value 16 LE || asset_id 32 LE || rseed 32 || label 32 LE || memo 64` (188 bytes; the
label is the note's blinded deposit label, ADR-0034 C4, which the recipient needs to spend the note and cannot
recompute). rho is not sent:
the circuit fixes it from the transaction's three nullifiers, which the pool logs, so the scanner recomputes it.
Every note uses the nested commitment of ADR-0030 P2 with the label of ADR-0034,
`H(note-cm; D, value, asset_id, H(note-owner; owner, rho, rcm, label))`,
from `@moor/circuits`.
`esk = PRF^expand(rseed, 0x04 || rho)` and `rcm = PRF^expand(rseed, 0x05 || rho)` (domain bytes 0x04 and 0x05),
`epk = [esk] g_d`, `key = BLAKE2b-256(personal "MOOR_v1_NoteKDF_", [esk] pk_d || epk)`, ChaCha20-Poly1305 with a zero
nonce (each key encrypts one message). The outgoing part encrypts `esk || pk_d || owner_d` under
`ock = BLAKE2b-256(personal "MOOR_v1_OutKey__", ovk || cm || epk)`. Ciphertext: `epk 32 || 204 || 112` = **348 bytes
for every output**, dummies included. `ExtData.ciphertextHashes[i] = keccak256(ciphertext_i)`, which `Pool.transact`
recomputes. Trial decryption takes `d` from the plaintext and accepts the note only if `epk == [esk] g_d`, `owner_d`
recomputes from `ok` and `d`, and the commitment recomputes to the one the pool logged. No view tag (ADR-0010 has not
ruled on one): every output costs one scalar multiplication and one AEAD attempt.

**Scanning.** `eth_getLogs` over `NullifierSpent` and `NoteCommitted`, paged by block range (2,000 by default), in log
order, with `SwapExecuted` and `SurplusNoteCommitted`. Each `transact` logs three nullifiers then five commitments
(four main outputs, the fee output), which gives rho for each output; a `swap` adds `SwapExecuted` before its five
commitments and, when the router paid above `minOut`, the surplus note as a sixth leaf with rho of output index 5. The tree mirror
must match leaf by leaf and its root must be one the pool has had (`isKnownRoot`, checked before each page is saved);
any mismatch stops the scanner without saving the page, so reopening it from the store retries cleanly. `confirmations`
keeps the scanner that many blocks behind the head; it defaults to `DEFAULT_CONFIRMATIONS` (10 blocks, about 20 s on
Base), and tests against a local node pass `0n`.
Zero-value outputs are ignored. A note is spent when its nullifier `H(nf; D, nk, rho, position)` is logged.

**Transactions (ADR-0022 D7/D8, ADR-0019 R1, ADR-0024, ADR-0025).** One join-split for every action.

- Inputs: this account's notes of the asset, largest first, at most two (the main lane's two slots); one spending key
  per proof (ADR-0024 C1). Unused slots get zero-value dummies with a random rho and position. Notes already in a
  prepared transaction are held back until the scanner sees them spent or its `deadline` passes, so two transactions
  built before the next sync do not collide; `release(tx)` frees them if the transaction is never sent.
- A recipient address (text or object) must be for the pool's chain.
- Deposit: `amount` is the amount entered E and `extAmount = +E`; `moorFee = depositFeeOf(E)` (0.15%, nearest unit,
  halves up) and the new note holds `E - moorFee`. Token deposits need an allowance of E on the token's vault.
- Private send: `extAmount = 0`, `token = 0` in ExtData so the asset is not shown, no MOOR fee; the recipient gets the
  whole amount, change goes to a fresh address of the sender.
- Withdrawal: `amount` is the amount entered E; `moorFee = moorFeeOf(E)` (0.15%, nearest unit, halves up); the
  recipient receives `E - moorFee`. The relayer fee and refund come from the fee lane, outside E and with no MOOR
  fee (ADR-0033), also for the native coin. `association` proves the notes' label against a set (ADR-0034 C8); the
  default is root 0, no proof.
- Fee lane: dummy in and out when self-submitting. With `relay` terms it spends one native note for
  `relayerFee + refund` and returns the change.
- Labels (ADR-0034 C3): a deposit draws a fresh secret, so its notes get a label nobody can recompute from public
  data; other transactions give their main outputs the label of their real inputs. Note selection takes notes of
  one label when that label alone covers the amount; otherwise it mixes labels, and `planSend`, `planWithdraw` and
  `planSwap` report `mixesLabels` so the app can say so first.
- Every output, dummies included, gets a ciphertext; then ExtData, `buildJoinSplit`, the proof, and
  `encodeFunctionData(poolAbi, 'transact', ...)`. Every proof has four main outputs (ADR-0030 P3); a send pays up to
  three addresses (`sendMany`) and keeps one slot for its change.
- Private Swap (`swap`, `planSwap`; ADR-0030 P4 to P9, proposal 5.2 to 5.4): `amount` is the amount entered E in
  `tokenIn`; the swap fee is `swapFeeOf(E)` (0.20%, nearest unit, halves up) in `ExtData.moorFee`, the router gets
  `E - fee` (`extAmount = -(E - fee)`), `token = tokenIn`, no recipient, no refund. `minOut` is public: the proof's
  output-asset notes hold exactly that much, and what the router pays above it becomes the surplus note, built on
  chain from this account's `P_s` (rho of output index 5, a fresh rseed) bound in `SwapData` with its ciphertext's
  hash. The surplus ciphertext is made before the value is known, so its plaintext carries value 0 and the scanner
  takes the value from `SurplusNoteCommitted`. The path is `encodeV3Path` from `tokenIn` through `route.via` to
  `tokenOut`, with the pool's wrapped native coin for the native coin at either end. The relayer fee always
  comes from a native fee-lane note, with no MOOR fee on it, also when the input is the native coin.
- Option A slots: the input-asset change, if any, takes one of the four main outputs; this account keeps one own
  output-asset note holding `minOut` minus the in-proof recipients, unless that is zero with two or more recipients,
  so no single in-proof note's value equals `minOut`. A single recipient may not take all of `minOut` (refused).
  Recipients get exactly the amounts entered, at most `minOut` in all; those that do not fit are paid after the swap by
  `payFollowUps`, three per private send, in the order entered, each send tagged as a follow-up in its own change
  memo. Unused slots carry zero-value notes; the main outputs of a swap are shuffled.
- History: `scanner.swaps()` lists this account's swaps (`SwapExecuted` of a transaction whose outputs open with its
  outgoing key), with what came back to its own notes (`kept`); payments made by a swap or its follow-up sends carry
  `swap` (the swap's position) and `followUp`.

## Tests

```sh
pnpm --filter @moor/shielded test       # unit tests, a few seconds
pnpm --filter @moor/shielded test:e2e   # local Anvil + real proofs, about 40 s
pnpm --filter @moor/shielded bench:browser [runs]   # browser proving benchmark (Playwright Chromium)
```

Relayer client tests run against mock relayers on local HTTP servers: ranking, the price band and its 1.2x bound,
the random order (every band member drawn first over many draws, never one outside the band), failover order, the fee
increase confirmation (asked only on an increase, against the last accepted fee, and a no), the POST body, polling, resend at the
same fee, re-proving after a timeout at a different fee, failover after an on-chain failure, stopping on an error about
the transaction, the earlier-job check, and that no two relayers are ever contacted at once. The relayed end-to-end
test (deposit, relayed send, two failovers, fee and sender checks) lives in moor-relayer, since it runs that service.

Unit tests: key-root and key known-answer vectors from a deterministic signature, signature malleability and
recovery checks, address round trips and rejections (every single-character change, uppercase, wrong chain or prefix,
bad version, `pk_d`, `owner_d`, length), F4Jumble vectors, encryption round trip, tamper and probing-attack
rejection, outgoing recovery, the scanner on synthetic logs (paging, spends, reopen, integrity failures), and the
transaction builder with a stub prover (calldata, fees, note selection, relay terms).

The end-to-end test needs Foundry (`anvil`, `forge`) and the UNSAFE proving key from
`pnpm --filter @moor/circuits sol:fixtures`. It starts `anvil --hardfork prague`, deploys the UNSAFE verifier, a mock
USDC and the Pool from the Foundry build, and runs: Alice signs in and deposits 1 ETH and 1,000 USDC; her scanner
shows both; she sends 250 USDC to a fresh `moort1...` address of Bob's, self-submitted; Bob's scanner finds the note;
Bob withdraws 100 USDC to a 0x address, which receives 99.9 USDC while 0.1 USDC accrues in the USDC vault; replaying
the withdrawal and proving a new one from a stale scanner both revert with `NullifierAlreadySpent`. Anvil is stopped
when the test ends.

## Proving times (UNSAFE test key, `JoinSplit(32)`, 33,930 constraints)

Measured 2026-12-10 on an Intel Core i7-11700F (8 cores, 16 threads), 32 GB, Windows 11; snarkjs 0.7.6. Each figure
is a full `groth16.fullProve`: witness generation, zkey load (57 MB, fetched from localhost) and proof.

| Where                                    | Single-threaded    | Multi-threaded                    |
| ---------------------------------------- | ------------------ | --------------------------------- |
| Chromium 159 (headless, `bench:browser`) | 20.4, 20.2, 20.1 s | 4.3, 4.3, 4.2 s (web workers, 16) |
| Node 24 (end-to-end test, build + prove) | not measured       | 5.0 to 5.6 s per transaction      |

## Not done yet

- Retrying follow-up sends: a failed one stops `payFollowUps` with a `FollowUpError` listing the recipients still
  unpaid; the app asks again. `payFollowUps` never releases notes itself: the submitter frees them only when the send
  certainly never went out (as `RelayClient` does). When submit throws, a send already seen spent counts as paid and
  the run goes on; one whose notes are still held, or that was submitted but not seen in time, is returned as
  `prepared`, since it may still land, and must not be paid again until it is seen spent or its deadline passes.
- A swap proof goes stale when the price moves below `minOut`; the app has to build a new one (ADR-0030 leaves how the
  app shows `minOut`, slippage and the deadline open).
- Rebuilding sent history from the outgoing ciphertexts (`decryptOutgoing` exists; the scanner does not call it).
- Proving in a Web Worker so the page stays responsive.
- Reorg rollback: the scanner reads up to `latest - confirmations` and cannot rewind a saved page; a reorg deeper than
  `confirmations` needs a rescan from a fresh store.
- The held-back notes of pending transactions live in the builder's memory only; a reload forgets them.

## Design choices made in this package

Where the documents fix a detail, it is followed; these are the open points this package settled.

1. **Key-root message.** Type `MoorAccountKey { purpose, notice }`, domain name `MOOR`, version `1`, no
   `verifyingContract`; the notice text in `KEY_ROOT_NOTICE`.
2. **Viewing keys.** `ivk` reduced as `mod (L - 1) + 1` from the 512-bit PRF, like `ask`; `ovk` and `vr` truncated to 32
   bytes as key-hierarchy 4.2 writes. No `dk`: see 3.
3. **Diversifier.** 11 uniformly random bytes, no FF1 PRP. With a random `j` the PRP adds nothing but a way back from
   `d` to `j`, and the wallet can label addresses by `d` itself.
4. **Address bytes.** `chain_tag` = the chain id as 4 bytes big-endian (so only chain ids below 2^32);
   `owner_d` little-endian; F4Jumble with its standard personalisations (an unkeyed permutation, so the standard
   test vectors apply); Anvil (31337) uses `moort`; lowercase only.
5. **KDF personalisations.** `MOOR_v1_NoteKDF_` (the proposal's 15-byte `MOOR_v1_NoteKDF` padded to 16, as ADR-0024
   C4 did for `MOOR_v1_SigSeed_`) and `MOOR_v1_OutKey__` for the outgoing key.
6. **esk.** `PRF^expand(rseed, 0x04 || rho)` with MOOR's `MOOR_v1_ExpandSd` PRF, the same function as `rcm` with
   domain byte 0x04, reduced to a nonzero scalar.
7. **Layout L-full with a 64-byte memo and a 32-byte label** (decision K-16 is open; the label is ADR-0034 C4): 348
   bytes per output, 1,740 per transaction (five outputs), plus 348 for a swap's surplus note, no view tag.
8. **Byte order** in the plaintext: value and asset id little-endian.
9. **rho not in the plaintext**: recomputed from the logged nullifiers.
10. **Zero-value outputs** are ignored by the scanner and not shown.
11. **Note selection**: largest first, at most two notes; the fee-lane note is the smallest native note that covers
    the fee lane.
12. **Withdrawal amount** is the amount entered E (the fee comes out of it), as ADR-0019 R1 states for fees.
13. **Deadline**: one hour from the client clock by default.
14. **Provisional (ADR-0030 does not rule):** follow-up sends go three recipients per send, in the order entered, one
    at a time, with no automatic retry and no limit on their number; a follow-up is linked to its swap by a tag in the
    memo of its own change note (`MOOR/v1/follow-up` and the swap's leaf position); a swap's main outputs are shuffled;
    a single recipient taking all of `minOut` is refused rather than moved to a follow-up send; with no recipients the
    user's own output-asset note holds all of `minOut` (the ADR-0030 P3 rule names recipients only); the relayer request
    for a swap is the v1 body plus `swapData` and `surplusCiphertext`.
