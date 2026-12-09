// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {MoorLimit} from "../../src/MoorLimit.sol";
import {TokenMover} from "./SwapMocks.sol";

/// @notice Test-only venue standing in for SwapRouter02: pulls `pull` of the input from its caller and pays `out` of
///         the output to `to` from its own pre-funded balance. Native output is paid as coin, as `unwrapWETH9` would.
contract MockVenue is TokenMover {
    receive() external payable {}

    function swap(address tokenIn, uint256 pull, address tokenOut, uint256 out, address to) external {
        if (pull != 0) _pull(tokenIn, msg.sender, pull);
        _pay(tokenOut, to, out);
    }

    /// @dev Pays native coin to its caller whatever the order's output token is.
    function pushNative(address tokenIn, uint256 pull, uint256 amount) external {
        if (pull != 0) _pull(tokenIn, msg.sender, pull);
        _pay(0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE, msg.sender, amount);
    }

    function fail() external pure {
        revert("MockVenue: no route");
    }

    function failSilently() external pure {
        revert();
    }
}

/// @notice Test-only venue that tries to fill or cancel again from inside a fill.
contract ReentrantVenue {
    function refill(MoorLimit limit, MoorLimit.Order calldata order, address target) external {
        limit.fill(order, target, "", 0);
    }

    function placeAgain(MoorLimit limit, MoorLimit.Order calldata order) external {
        limit.place(order);
    }
}

/// @notice Test-only venue that tries to take a maker's tokens directly instead of what it was approved for.
contract ThiefVenue is TokenMover {
    function stealFrom(address token, address victim, uint256 amount) external {
        _pull(token, victim, amount);
    }
}

/// @notice Test-only venue that pays the order's output to the contract and a side payment to someone else, as a
///         keeper could through SwapRouter02's fee-taking sweeps or a split route.
contract SkimmingVenue is TokenMover {
    function swap(address tokenIn, uint256 pull, address tokenOut, uint256 out, uint256 skim, address skimTo) external {
        _pull(tokenIn, msg.sender, pull);
        _pay(tokenOut, msg.sender, out);
        _pay(tokenOut, skimTo, skim);
    }
}

/// @notice Test-only keeper contract that tries to re-enter MoorLimit when its native keeper fee arrives.
contract ReentrantKeeper {
    MoorLimit internal immutable limit;
    MoorLimit.Order internal other;

    constructor(MoorLimit limit_) {
        limit = limit_;
    }

    function fill(MoorLimit.Order calldata order, MoorLimit.Order calldata other_, address target, bytes calldata data)
        external
    {
        other = other_;
        limit.fill(order, target, data, order.maxKeeperFee);
    }

    receive() external payable {
        limit.fill(other, address(0), "", 0);
    }
}
