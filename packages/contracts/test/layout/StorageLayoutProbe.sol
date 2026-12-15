// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {GovernedUpgradeable} from "../../src/governance/GovernedUpgradeable.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {SwapAdapter} from "../../src/pool/SwapAdapter.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {RelayRouter} from "../../src/RelayRouter.sol";
import {RelayerRegistry} from "../../src/RelayerRegistry.sol";

/// @notice Never deployed. Declares each ERC-7201 namespace struct as an ordinary variable so that the compiler's
///         storage layout of this contract lists every field's slot and offset; scripts/check-storage-layout.mjs
///         compares that against storage-layout.json, so an upgrade cannot move or retype a field already in use.
contract StorageLayoutProbe {
    GovernedUpgradeable.GovernedStorage internal governed;
    Pool.PoolStorage internal pool;
    Vault.VaultStorage internal vault;
    RelayerRegistry.RegistryStorage internal registry;
    RelayRouter.RouterStorage internal router;
    SwapAdapter.SwapAdapterStorage internal swapAdapter;
}
