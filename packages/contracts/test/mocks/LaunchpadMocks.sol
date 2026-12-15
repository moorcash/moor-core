// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {MockERC20} from "./MockTokens.sol";

/// @notice Test-only launchpad curve quoted in the native coin, with the shape of Pons V2's: `buy(quoteIn, minOut,
///         recipient)` paid in value and `sell(tokenIn, minOut, recipient)` pulled by `transferFrom`, a fixed price, a 1%
///         fee, and switches for the traps a real curve has: graduation (trading stops), a per-buy cap that refunds the
///         rest of the value, and a rule refusing contract callers.
contract MockBondingCurve {
    MockERC20 public immutable token;
    /// Tokens per wei of the native coin.
    uint256 public immutable rate;
    bool public graduated;
    bool public onlyAccounts;
    uint256 public maxQuoteIn;

    constructor(MockERC20 token_, uint256 rate_) {
        token = token_;
        rate = rate_;
    }

    function configure(bool graduated_, bool onlyAccounts_, uint256 maxQuoteIn_) external {
        graduated = graduated_;
        onlyAccounts = onlyAccounts_;
        maxQuoteIn = maxQuoteIn_;
    }

    function buy(uint256 quoteIn, uint256 minOut, address recipient) external payable returns (uint256 out) {
        require(!graduated, "graduated");
        require(!onlyAccounts || msg.sender == tx.origin, "no contracts");
        require(msg.value == quoteIn, "value");
        uint256 used = maxQuoteIn != 0 && quoteIn > maxQuoteIn ? maxQuoteIn : quoteIn;
        out = (used * rate * 99) / 100;
        require(out >= minOut, "slippage");
        token.mint(recipient, out);
        if (used < quoteIn) {
            (bool ok,) = msg.sender.call{value: quoteIn - used}("");
            require(ok, "refund");
        }
    }

    function sell(uint256 tokenIn, uint256 minOut, address recipient) external returns (uint256 out) {
        require(!graduated, "graduated");
        token.transferFrom(msg.sender, address(this), tokenIn);
        out = (tokenIn / rate) * 99 / 100;
        require(out >= minOut, "slippage");
        (bool ok,) = recipient.call{value: out}("");
        require(ok, "pay");
    }

    receive() external payable {}
}

/// @notice Test-only contract a route calls to see who calls it, or to try to take more than the route gave it.
contract RouteProbe {
    address[] public callers;

    function record() external {
        callers.push(msg.sender);
    }

    function callerCount() external view returns (uint256) {
        return callers.length;
    }
}
