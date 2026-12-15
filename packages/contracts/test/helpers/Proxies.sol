// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Governance} from "../../src/governance/Governance.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {RelayRouter} from "../../src/RelayRouter.sol";
import {RelayerRegistry} from "../../src/RelayerRegistry.sol";
import {Deploy} from "./Deploy.sol";

/// @notice Implementations and a governance created with the test contract, before `setUp`, so each helper below is a
///         single CREATE that a preceding `vm.expectRevert` applies to, and state snapshots taken in `setUp` keep them.
abstract contract Proxies {
    Governance internal governance = new Governance(address(this));
    Pool internal poolImplementation = new Pool();
    Vault internal vaultImplementation = new Vault();
    RelayerRegistry internal registryImplementation = new RelayerRegistry();
    RelayRouter internal routerImplementation = new RelayRouter();

    function _newPool(Pool.Config memory config) internal returns (Pool) {
        return Deploy.pool(poolImplementation, vaultImplementation, config, address(governance));
    }

    /// @dev A vault whose pool is this contract.
    function _newVault(address asset, uint256 cap, ISwapRouter02 swapRouter, IWETH9 wrapped) internal returns (Vault) {
        return Deploy.vault(vaultImplementation, asset, cap, swapRouter, wrapped, address(governance));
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
