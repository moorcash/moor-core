# Networks

Status: Draft. The prototypes deploy to a local Anvil chain only.

The MVP is EVM only, with Robinhood Chain as the first target; the contracts stay chain-agnostic EVM code. Chain
details come from configuration, never from constants in the contracts. Before any deployment beyond Anvil, the
chain needs an entry in the trust assumptions document (who can censor, reorder, upgrade or halt; ADR-0003), and the
deploy script's local-only guard has to be replaced through a reviewed change.

| Network | Chain id | RPC | Deploys allowed |
|---|---|---|---|
| Anvil (local) | 31337 | `http://127.0.0.1:8545` | Yes, `script/Deploy.s.sol`; `script/DeployPool.s.sol` (run `anvil --hardfork prague`) |
| Base Sepolia (testnet) | 84532 | to be configured | `script/DeployPool.s.sol` only, with the UNSAFE test verifier: test value only |
| Robinhood Chain testnet | to be confirmed | to be configured | No |
| Robinhood Chain mainnet | to be confirmed | to be configured | No |

Chain ids and RPC endpoints for Robinhood Chain are left blank on purpose: they will be taken from the chain's own
documentation when deployment is planned, not guessed here.

## Rules for any future network entry

- RPC URLs are configuration. If one carries an API key, it lives in a local, untracked environment file, never in
  this repository.
- No private key, mnemonic or keystore password is ever committed, logged or passed through a shared config file.
  Deployments use a hardware wallet or an interactive keystore prompt.
- Listed assets must be plain ERC-20s (ADR-0003). A token whose issuer can block or seize per holder is listed only
  with that power disclosed.
- MOOR does not pay, sponsor or refund gas on any network (ADR-0006).
