// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "../../src/interfaces/IERC20Minimal.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";

/// @notice Test-only WETH9: the canonical deposit, withdraw and ERC-20 behaviour, including `withdraw` paying with
///         Solidity's `transfer` (a 2,300 gas stipend), so a receiver that needs more gas fails here as it would on
///         chain.
contract MockWETH9 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    receive() external payable {
        deposit();
    }

    function deposit() public payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        payable(msg.sender).transfer(amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return transferFrom(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public returns (bool) {
        if (from != msg.sender && allowance[from][msg.sender] != type(uint256).max) {
            allowance[from][msg.sender] -= amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Test-only stand-in for Uniswap's SwapRouter02 (`exactInput` only). It pays a fixed rate from the path's
///         first token to its last, out of its own pre-funded balance, and parses the path the way the real router
///         does (20-byte token, then a 3-byte fee and a 20-byte token per hop). Like the real router's
///         `PeripheryPayments.pay`, when the first token is the wrapped native coin set with `setWrappedNative` and
///         the router holds at least `amountIn` of ETH, it wraps its own ETH and pulls nothing from the caller. By
///         default it reverts below `amountOutMinimum` like the real router; the tests can also make it misbehave:
///         ignore the minimum, pull less than `amountIn`, or call back into another contract mid-swap.
contract MockSwapRouter02 {
    struct Rate {
        uint256 numerator;
        uint256 denominator;
    }

    mapping(address tokenIn => mapping(address tokenOut => Rate)) public rates;
    bool public ignoreMinimum;
    uint256 public pullShortBy;
    address public wrappedNative;
    address public callbackTarget;
    bytes public callbackData;

    uint256 public swapCount;
    uint256 public lastHops;
    address public lastCaller;
    address public lastRecipient;
    uint24[] internal _lastFees;

    error InvalidPath();
    error NoRate(address tokenIn, address tokenOut);

    function setRate(address tokenIn, address tokenOut, uint256 numerator, uint256 denominator) external {
        rates[tokenIn][tokenOut] = Rate(numerator, denominator);
    }

    function setIgnoreMinimum(bool ignore) external {
        ignoreMinimum = ignore;
    }

    function setPullShortBy(uint256 amount) external {
        pullShortBy = amount;
    }

    function setWrappedNative(address weth) external {
        wrappedNative = weth;
    }

    function setCallback(address target, bytes calldata data) external {
        callbackTarget = target;
        callbackData = data;
    }

    function lastFees() external view returns (uint24[] memory) {
        return _lastFees;
    }

    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        Rate memory rate = rates[tokenIn][tokenOut];
        if (rate.denominator == 0) revert NoRate(tokenIn, tokenOut);
        return amountIn * rate.numerator / rate.denominator;
    }

    function exactInput(ISwapRouter02.ExactInputParams calldata params) external payable returns (uint256 amountOut) {
        bytes calldata path = params.path;
        if (path.length < 43 || (path.length - 20) % 23 != 0) revert InvalidPath();
        uint256 hops = (path.length - 20) / 23;
        delete _lastFees;
        for (uint256 i; i < hops; ++i) {
            _lastFees.push(uint24(bytes3(path[23 * i + 20:23 * i + 23])));
        }
        lastHops = hops;
        address tokenIn = address(bytes20(path[:20]));
        address tokenOut = address(bytes20(path[path.length - 20:]));
        return _swap(tokenIn, tokenOut, params.recipient, params.amountIn, params.amountOutMinimum);
    }

    function _swap(address tokenIn, address tokenOut, address recipient, uint256 amountIn, uint256 minimum)
        private
        returns (uint256 amountOut)
    {
        amountOut = quote(tokenIn, tokenOut, amountIn);
        if (!ignoreMinimum) require(amountOut >= minimum, "Too little received");
        if (tokenIn == wrappedNative && address(this).balance >= amountIn) {
            MockWETH9(payable(wrappedNative)).deposit{value: amountIn}();
        } else {
            IERC20Minimal(tokenIn).transferFrom(msg.sender, address(this), amountIn - pullShortBy);
        }
        if (callbackTarget != address(0)) {
            (bool ok, bytes memory ret) = callbackTarget.call(callbackData);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
        IERC20Minimal(tokenOut).transfer(recipient, amountOut);
        ++swapCount;
        lastCaller = msg.sender;
        lastRecipient = recipient;
    }
}
