// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "./IERC20Minimal.sol";

/// @notice The chain's wrapped native coin (WETH9 on Base). `withdraw` sends the coin with Solidity's `transfer`, so
///         the receiver gets a 2,300 gas stipend.
interface IWETH9 is IERC20Minimal {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}
