// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "../../src/interfaces/IERC20Minimal.sol";
import {IUniswapV3SwapCallback} from "../../src/interfaces/IUniswap.sol";

/// @notice Test-only constant-product pair with Uniswap v2's 0.30% fee and its swap rule: the caller pays first, then
///         asks for an output the reserves still cover after the fee.
contract MockV2Pair {
    address public immutable token0;
    address public immutable token1;
    uint112 internal reserve0;
    uint112 internal reserve1;

    constructor(address tokenA, address tokenB) {
        (token0, token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
    }

    function sync() external {
        reserve0 = uint112(IERC20Minimal(token0).balanceOf(address(this)));
        reserve1 = uint112(IERC20Minimal(token1).balanceOf(address(this)));
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (reserve0, reserve1, 0);
    }

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata) external {
        if (amount0Out != 0) IERC20Minimal(token0).transfer(to, amount0Out);
        if (amount1Out != 0) IERC20Minimal(token1).transfer(to, amount1Out);
        uint256 balance0 = IERC20Minimal(token0).balanceOf(address(this));
        uint256 balance1 = IERC20Minimal(token1).balanceOf(address(this));
        uint256 in0 = balance0 > reserve0 - amount0Out ? balance0 - (reserve0 - amount0Out) : 0;
        uint256 in1 = balance1 > reserve1 - amount1Out ? balance1 - (reserve1 - amount1Out) : 0;
        require((balance0 * 1000 - in0 * 3) * (balance1 * 1000 - in1 * 3) >= uint256(reserve0) * reserve1 * 1e6, "K");
        reserve0 = uint112(balance0);
        reserve1 = uint112(balance1);
    }
}

/// @notice Test-only factory: returns whatever pair or pool was registered, zero otherwise.
contract MockUniswapFactory {
    mapping(bytes32 key => address) internal entries;

    function setPair(address a, address b, address pair) external {
        entries[_key(a, b, 0)] = pair;
    }

    function setPool(address a, address b, uint24 fee, address pool) external {
        entries[_key(a, b, fee)] = pool;
    }

    function getPair(address a, address b) external view returns (address) {
        return entries[_key(a, b, 0)];
    }

    function getPool(address a, address b, uint24 fee) external view returns (address) {
        return entries[_key(a, b, fee)];
    }

    function _key(address a, address b, uint24 fee) internal pure returns (bytes32) {
        (address x, address y) = a < b ? (a, b) : (b, a);
        return keccak256(abi.encode(x, y, fee));
    }
}

/// @notice Test-only v3 pool that pays a fixed amount out and asks to be paid `takeBps` of the input, to stand in for
///         a pool that ran out of liquidity (a partial fill) or one that never calls back.
contract MockV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint256 public takeBps = 10_000;
    bool public callBack = true;

    constructor(address tokenA, address tokenB) {
        (token0, token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
    }

    function configure(uint256 takeBps_, bool callBack_) external {
        takeBps = takeBps_;
        callBack = callBack_;
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1)
    {
        int256 taken = (amountSpecified * int256(takeBps)) / 10_000;
        int256 out = taken / 2;
        (amount0, amount1) = zeroForOne ? (taken, -out) : (-out, taken);
        IERC20Minimal(zeroForOne ? token1 : token0).transfer(recipient, uint256(out));
        if (callBack) IUniswapV3SwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
    }
}

/// @notice Test-only contract that calls the adapter's callbacks directly, as an attacker would.
contract CallbackAttacker {
    function v3(address adapter, address token, uint256 amount) external {
        IUniswapV3SwapCallback(adapter).uniswapV3SwapCallback(int256(amount), 0, abi.encode(token, amount));
    }
}
