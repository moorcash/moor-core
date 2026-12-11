// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";
import {ISwapRouter02} from "../interfaces/ISwapRouter02.sol";
import {IWETH9} from "../interfaces/IWETH9.sol";
import {SafeTransfer} from "../libraries/SafeTransfer.sol";

/// @title Vault: holds one asset for one Pool
/// @notice Holds exactly one asset, the chain's native coin (`token == address(0)`) or one ERC-20, for the Pool that
///         deployed it. Only that Pool can move user funds in or out, and only inside one of its transactions; nobody
///         else can, MOOR included. Keeping each asset in its own vault means an issuer freezing one vault's address
///         stops only the transactions that touch that vault.
///
///         MOOR fees stay here until swept. The Pool moves each fee from `backed` to `accruedFees`; `sweepFees`, which
///         anyone may call and which takes no argument, sends all of `accruedFees` to the fixed `MOOR_FEE_RECIPIENT`.
///         So if an issuer freezes the fee recipient, only the sweep fails: withdrawals never send it anything.
///
///         Private Swap (ADR-0030 P5, P8, P9): the input vault offers `amountIn` to the one router fixed at
///         deployment, with an exact approval that never outlives the call, and the router pays the output vault
///         directly. The output vault measures its own balance change and adds it to `backed`; no deposit cap applies
///         to a swap's output (ADR-0030 P7). The native coin is wrapped to the chain's wrapped native coin before the
///         router call and unwrapped after it, in the same transaction, so the native vault only ever holds the coin.
/// @dev No owner, admin, pause, freeze, seizure, upgrade or recovery path (master spec Part II section 5, ADR-0002).
///      Pool, token, per-deposit cap and fee recipient are fixed. Two counters split the balance:
///      - `backed`, the ADR-0002 counter for user funds of this asset on this chain: it rises by the measured balance
///        change on every deposit and falls on every payout and every fee accrued;
///      - `accruedFees`, MOOR fees not yet swept: it rises only by a fee moved out of `backed` and falls only to zero,
///        by a sweep.
///      A payout can take at most `backed` and never touches `accruedFees`; a sweep takes exactly `accruedFees` and
///      never touches `backed`. Every payout and sweep reverts unless the balance afterwards still covers
///      `backed + accruedFees`, so balance == backed + accruedFees, plus anything forced in without a deposit
///      (self-destruct, a direct token transfer), which is never paid to anyone. Fee-on-transfer and rebasing tokens
///      are refused, because their deposits do not arrive in full.
///      The router and the wrapped native coin are fixed per chain by the Pool's constructor. They give nobody a power
///      over this vault: only the Pool can start a swap, and only after it has checked a proof.
contract Vault {
    using SafeTransfer for address;

    /// @notice The only address MOOR fees can go to (ADR-0021).
    address public constant MOOR_FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;

    address public immutable pool;
    /// @notice The asset this vault holds; `address(0)` is the native coin.
    address public immutable token;
    /// @notice Largest single deposit this vault accepts, fixed at deployment. Swap output is not a deposit and is
    ///         not capped (ADR-0030 P7).
    uint256 public immutable depositCap;
    /// @notice The chain's Uniswap SwapRouter02, the only router a Private Swap can call (ADR-0030 P8).
    ISwapRouter02 public immutable swapRouter;
    /// @notice The chain's wrapped native coin, which the router trades in place of the native coin (ADR-0030 P9).
    IWETH9 public immutable wrappedNative;

    /// @notice ADR-0002 backing counter of user funds: deposits in, minus every payout (withdrawals, relayer fees,
    ///         refunds) and every MOOR fee accrued.
    uint256 public backed;
    /// @notice MOOR fees taken out of `backed` and not yet swept to `MOOR_FEE_RECIPIENT`. Not user funds.
    uint256 public accruedFees;

    /// @dev Transient (EIP-1153): set while a deposit, payout or sweep runs, so a token or recipient hook cannot
    ///      start another one mid-way.
    bool private transient _entered;
    /// @dev Transient: set between `prepareSwapCredit` and `creditSwap`, with `_entered` held, so nothing else can
    ///      move this vault's balance while a swap's output is being measured.
    bool private transient _crediting;
    uint256 private transient _creditBase;

    error NotPool(address caller);
    error WrongAssetKind();
    error ZeroAmount();
    error DepositAboveCap(uint256 amount, uint256 cap);
    error DepositShortfall(uint256 expected, uint256 received);
    error BackingExceeded(uint256 amount, uint256 backed);
    error BalanceBelowBacked(uint256 balance, uint256 backed);
    error NativeTransferFailed(address to);
    error Reentrancy();
    error PathTooShort();
    error InputOverspent(uint256 minBalance, uint256 balance);
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error NoSwapPending();
    error UnexpectedNative(address from);

    event Deposited(address indexed from, uint256 amount);
    event Paid(address indexed to, uint256 amount);
    event FeeAccrued(uint256 amount);
    event FeesSwept(address indexed to, uint256 amount);
    /// @notice The input side of a Private Swap: `amountIn` left `backed` for the router, output paid to `recipient`.
    event SwapSent(address indexed recipient, uint256 amountIn);
    /// @notice The output side of a Private Swap: `amountOut` arrived from the router and was added to `backed`.
    event SwapCredited(uint256 amountOut);

    modifier onlyPool() {
        if (msg.sender != pool) revert NotPool(msg.sender);
        _;
    }

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    /// @dev Deployed by the Pool in its constructor, so `pool` is that Pool for the life of this vault.
    constructor(address token_, uint256 depositCap_, ISwapRouter02 swapRouter_, IWETH9 wrappedNative_) {
        pool = msg.sender;
        token = token_;
        depositCap = depositCap_;
        swapRouter = swapRouter_;
        wrappedNative = wrappedNative_;
    }

    /// @notice Accepts the native coin only from the wrapped native coin, when this native vault unwraps a swap's
    ///         output. Kept within WETH9's 2,300 gas stipend: it reads immutables only.
    receive() external payable {
        if (token != address(0) || msg.sender != address(wrappedNative)) revert UnexpectedNative(msg.sender);
    }

    /// @notice Pulls an ERC-20 deposit from `from`, who approved this vault. Called by the Pool for a deposit.
    function depositToken(address from, uint256 amount) external onlyPool nonReentrant {
        if (token == address(0)) revert WrongAssetKind();
        _checkDeposit(amount);
        uint256 before = _balance();
        token.safeTransferFrom(from, address(this), amount);
        uint256 received = _balance() - before;
        if (received != amount) revert DepositShortfall(amount, received);
        backed += amount;
        emit Deposited(from, amount);
    }

    /// @notice Takes a native-coin deposit the Pool forwards with the call.
    function depositNative(address from) external payable onlyPool nonReentrant {
        if (token != address(0)) revert WrongAssetKind();
        _checkDeposit(msg.value);
        backed += msg.value;
        emit Deposited(from, msg.value);
    }

    /// @notice Pays `amount` of this vault's asset to `to` out of `backed`. Called by the Pool after a proof is
    ///         accepted.
    function pay(address to, uint256 amount) external onlyPool nonReentrant {
        uint256 remaining = _takeFromBacked(amount);
        _send(to, amount);
        _checkCovered(remaining + accruedFees);
        emit Paid(to, amount);
    }

    /// @notice Moves a MOOR fee of `amount` from `backed` to `accruedFees`; nothing leaves the vault. Called by the
    ///         Pool after a proof is accepted.
    function accrueFee(uint256 amount) external onlyPool nonReentrant {
        _takeFromBacked(amount);
        accruedFees += amount;
        emit FeeAccrued(amount);
    }

    /// @notice Swaps `amountIn` of this vault's asset out of `backed` through the router, output to `recipient` (the
    ///         output vault). `path` is a Uniswap v3 path the Pool has checked; every path, one hop included, goes
    ///         through `exactInput` with `amountOutMinimum = minOut` (ADR-0030 P8). The router may take at most
    ///         `amountIn`; no allowance is left behind. Called by the Pool after a proof is accepted and the swap fee
    ///         accrued.
    /// @dev SwapRouter02 pays a WETH9 first hop from its own ETH when it holds enough, and then pulls nothing, so
    ///      anyone who parks ETH in the router could otherwise make every native or WETH input swap revert. What the
    ///      router did not take stays in this vault as excess outside `backed`, like a donation; the native vault
    ///      unwraps it first so it holds the native coin only. Provisional choice, not ruled in ADR-0030.
    function swapOut(uint256 amountIn, bytes calldata path, uint256 minOut, address recipient)
        external
        onlyPool
        nonReentrant
    {
        if (path.length < 43) revert PathTooShort();
        uint256 remaining = _takeFromBacked(amountIn);
        address tokenIn = token;
        if (tokenIn == address(0)) {
            tokenIn = address(wrappedNative);
            wrappedNative.deposit{value: amountIn}();
        }
        uint256 floor = IERC20Minimal(tokenIn).balanceOf(address(this)) - amountIn;
        tokenIn.forceApprove(address(swapRouter), amountIn);
        swapRouter.exactInput(
            ISwapRouter02.ExactInputParams({
                path: path, recipient: recipient, amountIn: amountIn, amountOutMinimum: minOut
            })
        );
        uint256 balanceIn = IERC20Minimal(tokenIn).balanceOf(address(this));
        if (balanceIn < floor) revert InputOverspent(floor, balanceIn);
        if (IERC20Minimal(tokenIn).allowance(address(this), address(swapRouter)) != 0) {
            tokenIn.forceApprove(address(swapRouter), 0);
        }
        uint256 unspent = balanceIn - floor;
        if (unspent != 0 && token == address(0)) wrappedNative.withdraw(unspent);
        _checkCovered(remaining + accruedFees);
        emit SwapSent(recipient, amountIn);
    }

    /// @notice Starts measuring a swap's output: records this vault's balance of the router-side token and holds the
    ///         vault's guard until `creditSwap`, so no deposit, payout or sweep can move the balance meanwhile. Called
    ///         by the Pool right before the input vault's `swapOut`.
    function prepareSwapCredit() external onlyPool {
        if (_entered) revert Reentrancy();
        _entered = true;
        _crediting = true;
        _creditBase = IERC20Minimal(_routerToken()).balanceOf(address(this));
    }

    /// @notice Adds what arrived since `prepareSwapCredit` to `backed` (unwrapping it first in the native vault) and
    ///         releases the guard. Reverts below `minOut`. No deposit cap: a swap's output is not a deposit.
    /// @return amountOut The measured output.
    function creditSwap(uint256 minOut) external onlyPool returns (uint256 amountOut) {
        if (!_crediting) revert NoSwapPending();
        amountOut = IERC20Minimal(_routerToken()).balanceOf(address(this)) - _creditBase;
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        if (token == address(0)) wrappedNative.withdraw(amountOut);
        backed += amountOut;
        _checkCovered(backed + accruedFees);
        _crediting = false;
        _entered = false;
        emit SwapCredited(amountOut);
    }

    /// @notice Sends every accrued MOOR fee to `MOOR_FEE_RECIPIENT`. Anyone may call it; it has no parameter, so the
    ///         caller chooses neither the amount nor where it goes, and it never touches `backed`. Reverts if the
    ///         transfer fails (for example an issuer froze the recipient); user withdrawals are unaffected.
    /// @return amount The amount swept; zero, with nothing sent, when no fee has accrued.
    function sweepFees() external nonReentrant returns (uint256 amount) {
        amount = accruedFees;
        if (amount == 0) return 0;
        accruedFees = 0;
        _send(MOOR_FEE_RECIPIENT, amount);
        _checkCovered(backed);
        emit FeesSwept(MOOR_FEE_RECIPIENT, amount);
    }

    /// @dev The token the router trades for this vault's asset.
    function _routerToken() private view returns (address) {
        return token == address(0) ? address(wrappedNative) : token;
    }

    function _takeFromBacked(uint256 amount) private returns (uint256 remaining) {
        if (amount == 0) revert ZeroAmount();
        uint256 current = backed;
        if (amount > current) revert BackingExceeded(amount, current);
        remaining = current - amount;
        backed = remaining;
    }

    function _send(address to, uint256 amount) private {
        if (token == address(0)) {
            _sendNative(to, amount);
        } else {
            token.safeTransfer(to, amount);
        }
    }

    /// @dev After funds leave: the balance must still cover what the vault owes, user funds plus unswept fees.
    function _checkCovered(uint256 owed) private view {
        uint256 balance = _balance();
        if (balance < owed) revert BalanceBelowBacked(balance, owed);
    }

    function _checkDeposit(uint256 amount) private view {
        if (amount == 0) revert ZeroAmount();
        if (amount > depositCap) revert DepositAboveCap(amount, depositCap);
    }

    function _balance() private view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20Minimal(token).balanceOf(address(this));
    }

    /// @dev Forwards all remaining gas, so contract wallets can receive, and copies no return data, so a recipient
    ///      cannot make the call expensive with a huge revert payload. Re-entry is blocked by this vault's guard and
    ///      the Pool's.
    function _sendNative(address to, uint256 amount) private {
        bool ok;
        assembly ("memory-safe") {
            ok := call(gas(), to, amount, 0, 0, 0, 0)
        }
        if (!ok) revert NativeTransferFailed(to);
    }
}
