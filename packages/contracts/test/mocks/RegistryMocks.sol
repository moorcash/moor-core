// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {MockERC20} from "./MockTokens.sol";

/// @notice Test-only token whose transfers report success and move nothing, to show a deposit that delivers no tokens
///         credits no stake.
contract HollowToken is MockERC20 {
    function _move(address, address, uint256) internal pure override {}
}

/// @notice Test-only token whose transfers return false instead of reverting.
contract FalseReturnToken is MockERC20 {
    function transfer(address, uint256) external pure override returns (bool) {
        return false;
    }

    function transferFrom(address, address, uint256) external pure override returns (bool) {
        return false;
    }
}
