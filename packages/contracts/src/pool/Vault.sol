// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";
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
contract Vault {
    using SafeTransfer for address;

    /// @notice The only address MOOR fees can go to (ADR-0021).
    address public constant MOOR_FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;

    address public immutable pool;
    /// @notice The asset this vault holds; `address(0)` is the native coin.
    address public immutable token;
    /// @notice Largest single deposit this vault accepts, fixed at deployment.
    uint256 public immutable depositCap;

    /// @notice ADR-0002 backing counter of user funds: deposits in, minus every payout (withdrawals, relayer fees,
    ///         refunds) and every MOOR fee accrued.
    uint256 public backed;
    /// @notice MOOR fees taken out of `backed` and not yet swept to `MOOR_FEE_RECIPIENT`. Not user funds.
    uint256 public accruedFees;

    /// @dev Transient (EIP-1153): set while a deposit, payout or sweep runs, so a token or recipient hook cannot
    ///      start another one mid-way.
    bool private transient _entered;

    error NotPool(address caller);
    error WrongAssetKind();
    error ZeroAmount();
    error DepositAboveCap(uint256 amount, uint256 cap);
    error DepositShortfall(uint256 expected, uint256 received);
    error BackingExceeded(uint256 amount, uint256 backed);
    error BalanceBelowBacked(uint256 balance, uint256 backed);
    error NativeTransferFailed(address to);
    error Reentrancy();

    event Deposited(address indexed from, uint256 amount);
    event Paid(address indexed to, uint256 amount);
    event FeeAccrued(uint256 amount);
    event FeesSwept(address indexed to, uint256 amount);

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
    constructor(address token_, uint256 depositCap_) {
        pool = msg.sender;
        token = token_;
        depositCap = depositCap_;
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
