// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";
import {IWETH9} from "../interfaces/IWETH9.sol";
import {SafeTransfer} from "../libraries/SafeTransfer.sol";

/// @title RouteExecutor: runs one swap hop as arbitrary calls, in a contract that exists for that hop alone (ADR-0047)
/// @notice The `SwapAdapter` deploys a fresh minimal clone of this contract for every "calls" hop, hands it the hop's
///         input, and has it run the route's calls against any venue: a launchpad bonding curve, an aggregator, a
///         hooked Uniswap v4 pool through Uniswap's own router, or anything else. A route lists one or more options;
///         each is tried in order and one that reverts leaves no trace, so a route can fall back, for example from a
///         launchpad curve to the Uniswap pool the token graduated into. Afterwards the clone wraps any native coin it
///         holds and hands its whole balance of the hop's input and output tokens back to the adapter.
///
///         The clone holds nothing before the hop and is never used again, so an allowance a route leaves behind, a
///         token sent to it, or state a venue keeps about it cannot reach another swap. It has no right over any MOOR
///         contract: vaults answer only their Pool, the Pool is locked for the whole swap, and the adapter refuses
///         calls to the input vault, the output vault, itself and this contract. What a route does with its own input
///         is the user's choice and the user's risk; the output vault counts only what actually arrives and the swap
///         reverts below the user's minimum.
/// @dev Calls carry two optional slots, since a route is written before the swap runs: when `amountOffset` is set, the
///      hop's input amount (measured when the calls start) is written as a 32-byte word at that offset of the call
///      data, and when `valueIsAmount` is set it is sent as the call's value, so a hop placed after another one spends
///      exactly what the earlier hop made; when `selfOffset` is set, the clone's own address is written there, for
///      venues that pay out to a named recipient.
contract RouteExecutor {
    using SafeTransfer for address;

    /// @dev One call of a route. An offset of NONE leaves the data as it is.
    struct Call {
        address target;
        uint256 value;
        bytes data;
        uint256 amountOffset;
        uint256 selfOffset;
        bool valueIsAmount;
    }

    uint256 public constant NONE = type(uint256).max;

    /// @notice The adapter that deploys and runs clones of this contract; the only caller `run` accepts.
    address public immutable adapter;
    IWETH9 public immutable wrappedNative;

    error NotAdapter(address caller);
    error NotSelf(address caller);
    error ForbiddenTarget(address target);
    error OffsetOutOfRange(uint256 offset, uint256 length);
    error RouteFailed();

    constructor(address adapter_, IWETH9 wrappedNative_) {
        adapter = adapter_;
        wrappedNative = wrappedNative_;
    }

    /// @notice Venues pay out the native coin here; it is wrapped before the clone hands back its balances.
    receive() external payable {}

    /// @notice Runs the first option that succeeds, then returns all of `tokenIn` and `tokenOut` it holds to the
    ///         adapter. `forbidden` are addresses no call may target (the vaults of this swap).
    function run(address tokenIn, address tokenOut, address[] calldata forbidden, Call[][] calldata options) external {
        if (msg.sender != adapter) revert NotAdapter(msg.sender);
        uint256 amount = IERC20Minimal(tokenIn).balanceOf(address(this));
        bool done;
        for (uint256 i; i < options.length && !done; ++i) {
            try this.attempt(options[i], forbidden, amount) {
                done = true;
            } catch {}
        }
        if (!done) revert RouteFailed();
        IWETH9 wrapped = wrappedNative;
        uint256 native = address(this).balance;
        if (native != 0) wrapped.deposit{value: native}();
        _returnAll(tokenIn);
        if (tokenOut != tokenIn) _returnAll(tokenOut);
    }

    /// @notice One option, all or nothing. Callable only by this clone itself, from `run`.
    function attempt(Call[] calldata calls, address[] calldata forbidden, uint256 amount) external {
        if (msg.sender != address(this)) revert NotSelf(msg.sender);
        for (uint256 i; i < calls.length; ++i) {
            Call calldata c = calls[i];
            address target = c.target;
            if (target == address(this) || target == adapter || target == address(0)) revert ForbiddenTarget(target);
            for (uint256 j; j < forbidden.length; ++j) {
                if (target == forbidden[j]) revert ForbiddenTarget(target);
            }
            bytes memory data = c.data;
            if (c.amountOffset != NONE) _write(data, c.amountOffset, amount);
            if (c.selfOffset != NONE) _write(data, c.selfOffset, uint256(uint160(address(this))));
            (bool ok, bytes memory reason) = target.call{value: c.valueIsAmount ? amount : c.value}(data);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(reason, 32), mload(reason))
                }
            }
        }
    }

    function _write(bytes memory data, uint256 offset, uint256 word) private pure {
        if (offset > data.length || data.length - offset < 32) revert OffsetOutOfRange(offset, data.length);
        assembly ("memory-safe") {
            mstore(add(add(data, 32), offset), word)
        }
    }

    function _returnAll(address token) private {
        uint256 balance = IERC20Minimal(token).balanceOf(address(this));
        if (balance != 0) token.safeTransfer(adapter, balance);
    }
}
