// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";
import {ISwapRouter02} from "../interfaces/ISwapRouter02.sol";
import {IWETH9} from "../interfaces/IWETH9.sol";
import {SafeTransfer} from "../libraries/SafeTransfer.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

/// @title Vault: holds one asset for one Pool
/// @notice Holds exactly one asset, the chain's native coin (`token == address(0)`) or one ERC-20, for the Pool that
///         created it. Under this implementation only that Pool can move user funds in or out, and only inside one
///         of its transactions; nobody else can, MOOR included. A passed governance vote can replace the
///         implementation of every vault at once, after its timelock (ADR-0046, ADR-0047). Keeping each asset in its
///         own vault means an issuer freezing one vault's address, or a token that misbehaves, stops or loses only
///         what that vault holds. Any ERC-20 can get a vault, the first time it is deposited or is a swap's output
///         (ADR-0047), so a vault's token may be hostile: every amount it moves is measured, and every call runs
///         under a reentrancy guard.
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
/// @dev No owner, admin, pause, freeze, seizure or recovery path (master spec Part II section 5, ADR-0002). Upgradeable
///      only by the MOOR Governance contract, after a passed token-holder vote and its timelock (ADR-0046): a new
///      implementation can change any rule below, so these hold for the current implementation, not for all time.
///      Each vault is a beacon proxy that `VaultFactory` deploys for the Pool; the beacon belongs to Governance.
///      Pool, token, per-deposit cap and fee recipient are set then and no function of this implementation changes
///      them. Two counters split the
///      balance:
///      - `backed`, the ADR-0002 counter for user funds of this asset on this chain: it rises by the measured balance
///        change on every deposit and falls on every payout and every fee accrued;
///      - `accruedFees`, MOOR fees not yet swept: it rises only by a fee moved out of `backed` and falls only to zero,
///        by a sweep.
///      A payout can take at most `backed` and never touches `accruedFees`; a sweep takes exactly `accruedFees` and
///      never touches `backed`. Every payout and sweep reverts unless the balance afterwards still covers
///      `backed + accruedFees`, so balance == backed + accruedFees, plus anything forced in without a deposit
///      (self-destruct, a direct token transfer), which is never paid to anyone. A fee-on-transfer token cannot be
///      deposited, because its deposit does not arrive in full, but it can arrive as a swap's output, which is
///      credited as measured; a token whose balance shrinks on its own (negative rebase) can leave its vault unable to
///      pay, which stays that token's loss alone (ADR-0047).
///      The router (the `SwapAdapter`) and the wrapped native coin are fixed per chain by the Pool. They give nobody
///      a power over this vault: only the Pool can start a swap, and only after it has checked a proof.
contract Vault is Initializable {
    using SafeTransfer for address;

    /// @custom:storage-location erc7201:moor.storage.Vault
    struct VaultStorage {
        address pool;
        address token;
        uint256 depositCap;
        ISwapRouter02 swapRouter;
        IWETH9 wrappedNative;
        uint256 backed;
        uint256 accruedFees;
    }

    /// @notice The only address MOOR fees can go to (ADR-0021).
    address public constant MOOR_FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;

    /// @dev keccak256(abi.encode(uint256(keccak256("moor.storage.Vault")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant VAULT_STORAGE = 0xead3c37fa50a326ee1bf803771384d8a63913e9e213538debfe32f01d59b6700;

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
        if (msg.sender != _vaultStorage().pool) revert NotPool(msg.sender);
        _;
    }

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @dev Called through the beacon proxy's constructor by `VaultFactory`, with `pool_` the factory's caller.
    function initialize(
        address pool_,
        address token_,
        uint256 depositCap_,
        ISwapRouter02 swapRouter_,
        IWETH9 wrappedNative_
    ) external initializer {
        VaultStorage storage $ = _vaultStorage();
        $.pool = pool_;
        $.token = token_;
        $.depositCap = depositCap_;
        $.swapRouter = swapRouter_;
        $.wrappedNative = wrappedNative_;
    }

    /// @notice Accepts the native coin only from the wrapped native coin, when this native vault unwraps a swap's
    ///         output. It must run within WETH9's 2,300 gas stipend behind the beacon proxy: the unwrap comes after
    ///         `swapOut` or `creditSwap` called the beacon and read both fields below in the same transaction, so
    ///         every access here is warm (EIP-2929).
    receive() external payable {
        VaultStorage storage $ = _vaultStorage();
        if ($.token != address(0) || msg.sender != address($.wrappedNative)) revert UnexpectedNative(msg.sender);
    }

    /// @notice The Pool this vault was created for, the only caller that can move user funds.
    function pool() external view returns (address) {
        return _vaultStorage().pool;
    }

    /// @notice The asset this vault holds; `address(0)` is the native coin.
    function token() external view returns (address) {
        return _vaultStorage().token;
    }

    /// @notice Largest single deposit this vault accepts, set at deployment. Swap output is not a deposit and is not
    ///         capped (ADR-0030 P7).
    function depositCap() external view returns (uint256) {
        return _vaultStorage().depositCap;
    }

    /// @notice The `SwapAdapter`, the only router a Private Swap can call (ADR-0030 P8, ADR-0047).
    function swapRouter() external view returns (ISwapRouter02) {
        return _vaultStorage().swapRouter;
    }

    /// @notice The chain's wrapped native coin, which the router trades in place of the native coin (ADR-0030 P9).
    function wrappedNative() external view returns (IWETH9) {
        return _vaultStorage().wrappedNative;
    }

    /// @notice ADR-0002 backing counter of user funds: deposits in, minus every payout (withdrawals, relayer fees,
    ///         refunds) and every MOOR fee accrued.
    function backed() external view returns (uint256) {
        return _vaultStorage().backed;
    }

    /// @notice MOOR fees taken out of `backed` and not yet swept to `MOOR_FEE_RECIPIENT`. Not user funds.
    function accruedFees() external view returns (uint256) {
        return _vaultStorage().accruedFees;
    }

    /// @notice Pulls an ERC-20 deposit from `from`, who approved this vault. Called by the Pool for a deposit.
    function depositToken(address from, uint256 amount) external onlyPool nonReentrant {
        VaultStorage storage $ = _vaultStorage();
        address asset = $.token;
        if (asset == address(0)) revert WrongAssetKind();
        _checkDeposit($, amount);
        uint256 before = _balance(asset);
        asset.safeTransferFrom(from, address(this), amount);
        uint256 received = _balance(asset) - before;
        if (received != amount) revert DepositShortfall(amount, received);
        $.backed += amount;
        emit Deposited(from, amount);
    }

    /// @notice Takes a native-coin deposit the Pool forwards with the call.
    function depositNative(address from) external payable onlyPool nonReentrant {
        VaultStorage storage $ = _vaultStorage();
        if ($.token != address(0)) revert WrongAssetKind();
        _checkDeposit($, msg.value);
        $.backed += msg.value;
        emit Deposited(from, msg.value);
    }

    /// @notice Pays `amount` of this vault's asset to `to` out of `backed`. Called by the Pool after a proof is
    ///         accepted.
    function pay(address to, uint256 amount) external onlyPool nonReentrant {
        VaultStorage storage $ = _vaultStorage();
        uint256 remaining = _takeFromBacked($, amount);
        address asset = $.token;
        _send(asset, to, amount);
        _checkCovered(asset, remaining + $.accruedFees);
        emit Paid(to, amount);
    }

    /// @notice Moves a MOOR fee of `amount` from `backed` to `accruedFees`; nothing leaves the vault. Called by the
    ///         Pool after a proof is accepted.
    function accrueFee(uint256 amount) external onlyPool nonReentrant {
        VaultStorage storage $ = _vaultStorage();
        _takeFromBacked($, amount);
        $.accruedFees += amount;
        emit FeeAccrued(amount);
    }

    /// @notice Swaps `amountIn` of this vault's asset out of `backed` through the router, output to `recipient` (the
    ///         output vault). `path` is a `SwapAdapter` path whose ends the Pool has checked; every path goes through
    ///         `exactInput` with `amountOutMinimum = minOut` (ADR-0030 P8, ADR-0047). The router may take at most
    ///         `amountIn`; no allowance is left behind. Called by the Pool after a proof is accepted and the swap fee
    ///         accrued.
    /// @dev Whatever the router did not take stays in this vault as excess outside `backed`, like a donation; the
    ///      native vault unwraps it first so it holds the native coin only.
    function swapOut(uint256 amountIn, bytes calldata path, uint256 minOut, address recipient)
        external
        onlyPool
        nonReentrant
    {
        if (path.length < 43) revert PathTooShort();
        VaultStorage storage $ = _vaultStorage();
        uint256 remaining = _takeFromBacked($, amountIn);
        address asset = $.token;
        IWETH9 wrapped = $.wrappedNative;
        ISwapRouter02 router = $.swapRouter;
        address tokenIn = asset;
        if (asset == address(0)) {
            tokenIn = address(wrapped);
            wrapped.deposit{value: amountIn}();
        }
        uint256 floor = IERC20Minimal(tokenIn).balanceOf(address(this)) - amountIn;
        tokenIn.forceApprove(address(router), amountIn);
        router.exactInput(
            ISwapRouter02.ExactInputParams({
                path: path, recipient: recipient, amountIn: amountIn, amountOutMinimum: minOut
            })
        );
        uint256 balanceIn = IERC20Minimal(tokenIn).balanceOf(address(this));
        if (balanceIn < floor) revert InputOverspent(floor, balanceIn);
        if (IERC20Minimal(tokenIn).allowance(address(this), address(router)) != 0) {
            tokenIn.forceApprove(address(router), 0);
        }
        uint256 unspent = balanceIn - floor;
        if (unspent != 0 && asset == address(0)) wrapped.withdraw(unspent);
        _checkCovered(asset, remaining + $.accruedFees);
        emit SwapSent(recipient, amountIn);
    }

    /// @notice Starts measuring a swap's output: records this vault's balance of the router-side token and holds the
    ///         vault's guard until `creditSwap`, so no deposit, payout or sweep can move the balance meanwhile. Called
    ///         by the Pool right before the input vault's `swapOut`.
    function prepareSwapCredit() external onlyPool {
        if (_entered) revert Reentrancy();
        _entered = true;
        _crediting = true;
        _creditBase = IERC20Minimal(_routerToken(_vaultStorage())).balanceOf(address(this));
    }

    /// @notice Adds what arrived since `prepareSwapCredit` to `backed` (unwrapping it first in the native vault) and
    ///         releases the guard. Reverts below `minOut`. No deposit cap: a swap's output is not a deposit.
    /// @return amountOut The measured output.
    function creditSwap(uint256 minOut) external onlyPool returns (uint256 amountOut) {
        if (!_crediting) revert NoSwapPending();
        VaultStorage storage $ = _vaultStorage();
        amountOut = IERC20Minimal(_routerToken($)).balanceOf(address(this)) - _creditBase;
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        address asset = $.token;
        if (asset == address(0)) $.wrappedNative.withdraw(amountOut);
        uint256 backedAfter = $.backed + amountOut;
        $.backed = backedAfter;
        _checkCovered(asset, backedAfter + $.accruedFees);
        _crediting = false;
        _entered = false;
        emit SwapCredited(amountOut);
    }

    /// @notice Sends every accrued MOOR fee to `MOOR_FEE_RECIPIENT`. Anyone may call it; it has no parameter, so the
    ///         caller chooses neither the amount nor where it goes, and it never touches `backed`. Reverts if the
    ///         transfer fails (for example an issuer froze the recipient); user withdrawals are unaffected.
    /// @return amount The amount swept; zero, with nothing sent, when no fee has accrued.
    function sweepFees() external nonReentrant returns (uint256 amount) {
        VaultStorage storage $ = _vaultStorage();
        amount = $.accruedFees;
        if (amount == 0) return 0;
        $.accruedFees = 0;
        address asset = $.token;
        _send(asset, MOOR_FEE_RECIPIENT, amount);
        _checkCovered(asset, $.backed);
        emit FeesSwept(MOOR_FEE_RECIPIENT, amount);
    }

    /// @dev The token the router trades for this vault's asset.
    function _routerToken(VaultStorage storage $) private view returns (address) {
        address asset = $.token;
        return asset == address(0) ? address($.wrappedNative) : asset;
    }

    function _takeFromBacked(VaultStorage storage $, uint256 amount) private returns (uint256 remaining) {
        if (amount == 0) revert ZeroAmount();
        uint256 current = $.backed;
        if (amount > current) revert BackingExceeded(amount, current);
        remaining = current - amount;
        $.backed = remaining;
    }

    function _send(address asset, address to, uint256 amount) private {
        if (asset == address(0)) {
            _sendNative(to, amount);
        } else {
            asset.safeTransfer(to, amount);
        }
    }

    /// @dev After funds leave: the balance must still cover what the vault owes, user funds plus unswept fees.
    function _checkCovered(address asset, uint256 owed) private view {
        uint256 balance = _balance(asset);
        if (balance < owed) revert BalanceBelowBacked(balance, owed);
    }

    function _checkDeposit(VaultStorage storage $, uint256 amount) private view {
        if (amount == 0) revert ZeroAmount();
        uint256 cap = $.depositCap;
        if (amount > cap) revert DepositAboveCap(amount, cap);
    }

    function _balance(address asset) private view returns (uint256) {
        return asset == address(0) ? address(this).balance : IERC20Minimal(asset).balanceOf(address(this));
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

    function _vaultStorage() private pure returns (VaultStorage storage $) {
        assembly ("memory-safe") {
            $.slot := VAULT_STORAGE
        }
    }
}
