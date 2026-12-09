// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {IERC20Minimal} from "./interfaces/IERC20Minimal.sol";
import {SafeTransfer} from "./libraries/SafeTransfer.sol";

/// @title MoorSwap: public swap contract
/// @notice Takes a public swap from the caller, keeps the MOOR fee, hands the rest to one aggregator on a list fixed at
///         deployment, and sends everything the aggregator returns to the caller in the same transaction. The caller
///         sees one contract to call; the aggregator still shows up in the internal calls and logs of the transaction.
///         Public swaps are public: nothing here hides the caller, the amounts or the route.
/// @dev No owner, admin, pause, freeze, seizure, upgrade or recovery path (master spec v1.6, ADR-0002). The fee
///      recipient, fee rate and target list are fixed in the constructor and nothing can change them. The router
///      only ever pulls from `msg.sender`, never delegatecalls, and measures both tokens before and after the target
///      call: every unit of either token that arrived during the swap goes back to the caller (output plus unspent
///      input), so it keeps no user funds once the transaction ends.
///      The aggregator calldata must name this router as the recipient of the output; output sent elsewhere is not
///      measured and the swap reverts with `NoOutput` or `InsufficientOutput`. A fee-on-transfer output token
///      delivers less than `amountOut` to the caller: `minAmountOut` bounds what the router received.
contract MoorSwap {
    using SafeTransfer for address;

    address public constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    uint256 public constant MAX_FEE_BPS = 10;
    uint256 private constant BPS = 10_000;

    address public immutable feeRecipient;
    uint256 public immutable feeBps;

    address[] private _targets;
    mapping(address target => bool) public isAllowedTarget;

    /// @dev Transient (EIP-1153): set only for the duration of a swap, so native coin can arrive only mid-swap.
    bool private transient _entered;
    /// @dev Transient: set only while a swap with a native leg runs. Native coin arriving in an ERC-20 to ERC-20 swap
    ///      would be no one's input or output and would stay in the router for good, so it is refused.
    bool private transient _nativeLeg;

    /// @notice `amountIn` is what the router actually received from the caller, before the fee and before any refund
    ///         of input the target left unspent. `fee` is in `tokenIn`.
    event Swapped(
        address indexed user,
        address indexed tokenIn,
        uint256 amountIn,
        address indexed tokenOut,
        uint256 amountOut,
        address target,
        uint256 fee
    );

    error Reentrancy();
    error ZeroAddress();
    error FeeTooHigh(uint256 feeBps);
    error NoTargets();
    error InvalidTarget(address target);
    error DuplicateTarget(address target);
    error TargetNotAllowed(address target);
    error SameToken();
    error ZeroAmount();
    error NativeValueMismatch(uint256 expected, uint256 sent);
    error SwapCallFailed();
    error NoOutput();
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
    error NativeTransferFailed(address to);
    error UnexpectedNative();

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
        _nativeLeg = false;
    }

    constructor(address feeRecipient_, uint256 feeBps_, address[] memory targets_) {
        if (feeRecipient_ == address(0)) revert ZeroAddress();
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh(feeBps_);
        if (targets_.length == 0) revert NoTargets();
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        for (uint256 i; i < targets_.length; ++i) {
            address target = targets_[i];
            if (target == address(0) || target == NATIVE || target == address(this) || target.code.length == 0) {
                revert InvalidTarget(target);
            }
            if (isAllowedTarget[target]) revert DuplicateTarget(target);
            isAllowedTarget[target] = true;
            _targets.push(target);
        }
    }

    /// @dev Only accepts native coin while a swap with a native leg is running: native output from the target, or
    ///      native input the target hands back unspent. Anything else reverts instead of getting stuck here.
    receive() external payable {
        if (!_entered || !_nativeLeg) revert UnexpectedNative();
    }

    function allowedTargets() external view returns (address[] memory) {
        return _targets;
    }

    /// @notice Swaps `amountIn` of `tokenIn` (or native coin, as `NATIVE`) for at least `minAmountOut` of `tokenOut`
    ///         through `target`, an aggregator on the fixed list, called with `data`. The caller must approve this
    ///         router for `amountIn` of `tokenIn` first. Input the target does not spend is refunded.
    function swap(
        address tokenIn,
        uint256 amountIn,
        address tokenOut,
        uint256 minAmountOut,
        address target,
        bytes calldata data
    ) external payable nonReentrant returns (uint256 amountOut) {
        _checkSwap(tokenIn, amountIn, tokenOut, target);

        if (tokenIn == NATIVE || tokenOut == NATIVE) _nativeLeg = true;

        uint256 inBefore = _balance(tokenIn) - msg.value;

        uint256 received = _pullInput(tokenIn, amountIn);
        uint256 fee = received * feeBps / BPS;
        // feeBps <= MAX_FEE_BPS keeps the fee below `received`, so something is always forwarded.
        uint256 forwarded = received - fee;
        if (fee != 0) _send(tokenIn, feeRecipient, fee);

        // Read only after the input has arrived: for a token with two entry points over one ledger, a reading taken
        // earlier would count the caller's own input as output and pay it out a second time from other balances.
        uint256 outBefore = _balance(tokenOut);
        _callTarget(tokenIn, forwarded, target, data);

        // Fails closed if the target pulled more than it was given: the subtraction underflows.
        uint256 unspent = _balance(tokenIn) - inBefore;
        amountOut = _balance(tokenOut) - outBefore;
        if (amountOut == 0) revert NoOutput();
        if (amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);

        if (unspent != 0) _send(tokenIn, msg.sender, unspent);
        _send(tokenOut, msg.sender, amountOut);

        emit Swapped(msg.sender, tokenIn, received, tokenOut, amountOut, target, fee);
    }

    function _checkSwap(address tokenIn, uint256 amountIn, address tokenOut, address target) private view {
        if (tokenIn == address(0) || tokenOut == address(0)) revert ZeroAddress();
        if (tokenIn == tokenOut) revert SameToken();
        if (amountIn == 0) revert ZeroAmount();
        // Token addresses are never valid targets: a call to a token from this router could spend the approvals
        // users gave the router.
        if (!isAllowedTarget[target] || target == tokenIn || target == tokenOut) revert TargetNotAllowed(target);
        if (tokenIn == NATIVE) {
            if (msg.value != amountIn) revert NativeValueMismatch(amountIn, msg.value);
        } else if (msg.value != 0) {
            revert NativeValueMismatch(0, msg.value);
        }
    }

    /// @dev Credits what actually arrived, so fee-on-transfer input pays the fee on the received amount only.
    function _pullInput(address tokenIn, uint256 amountIn) private returns (uint256 received) {
        if (tokenIn == NATIVE) return msg.value;
        uint256 before = _balance(tokenIn);
        tokenIn.safeTransferFrom(msg.sender, address(this), amountIn);
        received = _balance(tokenIn) - before;
        if (received == 0) revert ZeroAmount();
    }

    function _callTarget(address tokenIn, uint256 forwarded, address target, bytes calldata data) private {
        bool ok;
        bytes memory ret;
        if (tokenIn == NATIVE) {
            (ok, ret) = target.call{value: forwarded}(data);
        } else {
            tokenIn.forceApprove(target, forwarded);
            (ok, ret) = target.call(data);
            // Never leave an allowance behind, whatever the target pulled.
            if (IERC20Minimal(tokenIn).allowance(address(this), target) != 0) tokenIn.forceApprove(target, 0);
        }
        if (!ok) {
            if (ret.length == 0) revert SwapCallFailed();
            // Pass the aggregator's own revert reason through so the app can show the real cause.
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function _send(address token, address to, uint256 amount) private {
        if (token == NATIVE) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert NativeTransferFailed(to);
        } else {
            token.safeTransfer(to, amount);
        }
    }

    function _balance(address token) private view returns (uint256) {
        if (token == NATIVE) return address(this).balance;
        return IERC20Minimal(token).balanceOf(address(this));
    }
}
