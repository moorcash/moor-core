// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {MoorRouter} from "../../src/MoorRouter.sol";

address constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

/// @notice Test-only token shaped like mainnet USDT: no return values, and approve reverts when changing one non-zero
///         allowance to another.
contract UsdtLikeToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "USDT: reset allowance first");
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// @notice Shared token plumbing for the mock aggregators. Uses low-level calls so tokens without return values work.
abstract contract TokenMover {
    function _pull(address token, address from, uint256 amount) internal {
        (bool ok, bytes memory ret) =
            token.call(abi.encodeWithSignature("transferFrom(address,address,uint256)", from, address(this), amount));
        _check(ok, ret);
    }

    function _pay(address token, address to, uint256 amount) internal {
        if (token == NATIVE) {
            (bool sent,) = to.call{value: amount}("");
            require(sent, "native send failed");
            return;
        }
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        _check(ok, ret);
    }

    function _check(bool ok, bytes memory ret) private pure {
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        require(ret.length == 0 || abi.decode(ret, (bool)), "token returned false");
    }
}

/// @notice Test-only aggregator that pulls `pull` of the input from its caller, optionally hands back `nativeRefund`
///         of native input, and pays `out` of the output to `to`. Output comes from its own pre-funded balance.
contract MockAggregator is TokenMover {
    receive() external payable {}

    function swap(address tokenIn, uint256 pull, address tokenOut, uint256 out, address to, uint256 nativeRefund)
        external
        payable
    {
        if (tokenIn != NATIVE && pull != 0) _pull(tokenIn, msg.sender, pull);
        if (nativeRefund != 0) _pay(NATIVE, msg.sender, nativeRefund);
        _pay(tokenOut, to, out);
    }

    function fail() external pure {
        revert("MockAggregator: no route");
    }

    function failSilently() external pure {
        revert();
    }
}

/// @notice Test-only aggregator that tries to call back into the router mid-swap.
contract ReentrantAggregator {
    function attack(MoorRouter router, address tokenIn, uint256 amountIn, address tokenOut) external {
        router.swap(tokenIn, amountIn, tokenOut, 0, address(this), "");
    }
}

/// @notice Test-only aggregator that tries to take tokens it was not given: from a third party who approved the
///         router, or more than the router approved.
contract ThiefAggregator is TokenMover {
    function stealFrom(address token, address victim, uint256 amount) external {
        _pull(token, victim, amount);
    }

    function pullMore(address token, uint256 amount) external {
        _pull(token, msg.sender, amount);
    }
}

/// @notice Test-only token with two entry points over one ledger (like the old TUSD or sUSD proxy pair): moving
///         tokens through either address changes the balance both report.
contract DoubleEntryToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public secondEntry;

    constructor() {
        secondEntry = address(new SecondEntry(this));
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        return approveFor(msg.sender, spender, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return transferFor(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        return transferFromFor(msg.sender, from, to, amount);
    }

    function approveFor(address owner, address spender, uint256 amount) public returns (bool) {
        require(msg.sender == secondEntry || msg.sender == owner, "not entry");
        allowance[owner][spender] = amount;
        return true;
    }

    function transferFor(address from, address to, uint256 amount) public returns (bool) {
        require(msg.sender == secondEntry || msg.sender == from, "not entry");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFromFor(address spender, address from, address to, uint256 amount) public returns (bool) {
        require(msg.sender == secondEntry || msg.sender == spender, "not entry");
        allowance[from][spender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract SecondEntry {
    DoubleEntryToken internal immutable main;

    constructor(DoubleEntryToken main_) {
        main = main_;
    }

    function balanceOf(address account) external view returns (uint256) {
        return main.balanceOf(account);
    }

    function allowance(address owner, address spender) external view returns (uint256) {
        return main.allowance(owner, spender);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        return main.approveFor(msg.sender, spender, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return main.transferFor(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        return main.transferFromFor(msg.sender, from, to, amount);
    }
}
