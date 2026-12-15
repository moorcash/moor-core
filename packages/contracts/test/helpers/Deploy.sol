// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {RelayerRegistry} from "../../src/RelayerRegistry.sol";

/// @notice Proxy deployments for tests, each one CREATE from the calling contract, so a `vm.expectRevert` placed
///         before the call sees the initializer's revert. Implementations are deployed once by the caller.
library Deploy {
    function pool(Pool implementation, Vault vaultImplementation, Pool.Config memory config, address governance)
        internal
        returns (Pool)
    {
        bytes memory init = abi.encodeCall(Pool.initialize, (config, address(vaultImplementation), governance));
        return Pool(address(new ERC1967Proxy(address(implementation), init)));
    }

    /// @dev A vault whose pool is the calling contract.
    function vault(
        Vault implementation,
        address token,
        uint256 depositCap,
        ISwapRouter02 router,
        IWETH9 wrappedNative,
        address governance
    ) internal returns (Vault) {
        bytes memory init = abi.encodeCall(Vault.initialize, (token, depositCap, router, wrappedNative, governance));
        return Vault(payable(address(new ERC1967Proxy(address(implementation), init))));
    }

    function registry(
        RelayerRegistry implementation,
        address routerImplementation,
        address stakeToken,
        uint256 minStake,
        uint64 unstakeDelay,
        RelayerRegistry.BurnConfig memory burn,
        address governance
    ) internal returns (RelayerRegistry) {
        bytes memory init = abi.encodeCall(
            RelayerRegistry.initialize, (stakeToken, minStake, unstakeDelay, burn, routerImplementation, governance)
        );
        return RelayerRegistry(address(new ERC1967Proxy(address(implementation), init)));
    }
}
