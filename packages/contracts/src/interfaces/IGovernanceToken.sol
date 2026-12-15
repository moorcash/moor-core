// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "./IERC20Minimal.sol";

/// @notice What Governance needs from the MOOR token: transfers in and out, and the supply its thresholds are shares of.
interface IGovernanceToken is IERC20Minimal {
    function totalSupply() external view returns (uint256);
}
