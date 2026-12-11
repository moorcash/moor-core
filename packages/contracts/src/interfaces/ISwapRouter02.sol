// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

/// @notice The exact-input call of Uniswap's SwapRouter02 (`IV3SwapRouter` in Uniswap/swap-router-contracts) the
///         vaults use, for one hop and several alike (ADR-0030 P8). Unlike the first v3 `SwapRouter`, the struct
///         carries no deadline: the Pool checks the transaction's deadline itself. The router reverts when it would
///         pay `recipient` less than `amountOutMinimum`. It pulls at most `amountIn` from the caller: when the first
///         token is WETH9 and the router already holds that much ETH, it pays with its own ETH and pulls nothing.
interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}
