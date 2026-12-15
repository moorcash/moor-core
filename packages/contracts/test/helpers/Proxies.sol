// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {Governance} from "../../src/governance/Governance.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {VaultFactory} from "../../src/pool/VaultFactory.sol";
import {RelayRouter} from "../../src/RelayRouter.sol";
import {RelayerRegistry} from "../../src/RelayerRegistry.sol";
import {Deploy} from "./Deploy.sol";

/// @notice Implementations and a governance created with the test contract, before `setUp`, so each helper below is a
///         single CREATE that a preceding `vm.expectRevert` applies to, and state snapshots taken in `setUp` keep them.
abstract contract Proxies {
    Governance internal governance = new Governance(address(this));
    Pool internal poolImplementation = new Pool();
    Vault internal vaultImplementation = new Vault();
    UpgradeableBeacon internal vaultBeacon = new UpgradeableBeacon(address(vaultImplementation), address(governance));
    VaultFactory internal vaultFactory = new VaultFactory(address(vaultBeacon));
    RelayerRegistry internal registryImplementation = new RelayerRegistry();
    RelayRouter internal routerImplementation = new RelayRouter();

    function _newPool(Pool.Config memory config) internal returns (Pool) {
        return Deploy.pool(poolImplementation, vaultFactory, config, address(governance));
    }

    /// @dev A vault whose pool is this contract.
    function _newVault(address asset, uint256 cap, ISwapRouter02 swapRouter, IWETH9 wrapped) internal returns (Vault) {
        return Deploy.vault(address(vaultBeacon), asset, cap, swapRouter, wrapped);
    }

    function _newRegistry(
        address stakeToken,
        uint256 minStake,
        uint64 unstakeDelay,
        RelayerRegistry.BurnConfig memory burn
    ) internal returns (RelayerRegistry) {
        return Deploy.registry(
            registryImplementation,
            address(routerImplementation),
            stakeToken,
            minStake,
            unstakeDelay,
            burn,
            address(governance)
        );
    }
}
