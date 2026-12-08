// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

/// @notice Phase A deploys only to a local Anvil chain. Any other chain id stops the script before it broadcasts.
abstract contract LocalOnly {
    uint256 internal constant ANVIL_CHAIN_ID = 31_337;

    error NotLocalChain(uint256 chainId);

    function _requireLocalChain() internal view {
        if (block.chainid != ANVIL_CHAIN_ID) revert NotLocalChain(block.chainid);
    }
}
