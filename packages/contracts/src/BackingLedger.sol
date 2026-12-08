// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {IERC20Minimal} from "./interfaces/IERC20Minimal.sol";
import {SafeTransfer} from "./libraries/SafeTransfer.sol";

/// @title Per-asset, per-chain backing ledger (ADR-0002)
/// @notice Public `backed[c][a]` and `claims[c][a]` counters a pool keeps in its own state. Every change checks, in
///         the same code path, that `claims <= backed` and that the token balance the contract holds is at least
///         `backed`. A change that would break either reverts. The ledger bounds the loss from an inflation bug to
///         the value backed for one asset on one chain; it does not prevent theft through a forged proof.
/// @dev Abstract on purpose: only an inheriting pool can move the counters, through internal functions. There is no
///      owner, admin, pause, freeze, seize, withdraw-only switch or recovery path, and none may be added
///      (ADR-0002, master spec Part II section 5). The counters are keyed by the chain id recorded at deployment
///      (`HOME_CHAIN_ID`), not by the live `block.chainid`: if a fork ever changes the chain id, reads keyed by the
///      live value would see zero backing while the tokens stay in the contract, and with no admin path every outflow
///      would revert forever. Cross-chain moves (a later phase) can still name another chain id explicitly.
///      ADR-0005 requires per-version counters. That is met by deploying one ledger-holding pool per crypto_version,
///      so a migration debits the v1 pool and credits the v2 pool in one transaction.
///      Every internal mutator requires the `nonReentrant` guard to be active and reverts with `NotInGuardedCall`
///      otherwise, so an inheriting pool that forgets the modifier fails closed instead of running unguarded.
///      Outflows may only spend `backed - claims`: value recorded as claimable for open batches is not available
///      to withdrawals until it is claimed into notes. The batch-level invariant "claims <= output recorded for open
///      batches" needs batch logic, which is not built.
abstract contract BackingLedger {
    using SafeTransfer for address;

    /// @notice The chain this ledger was deployed on; every counter below is keyed by it.
    uint256 public immutable HOME_CHAIN_ID;

    mapping(uint256 chainId => mapping(address asset => uint256)) public backed;
    mapping(uint256 chainId => mapping(address asset => uint256)) public claims;

    /// @dev Transient re-entrancy flag (EIP-1153); cleared at the end of every guarded call.
    bool private transient _entered;

    event BackingChanged(uint256 indexed chainId, address indexed asset, uint256 backed, uint256 claims);

    error Reentrancy();
    error NotInGuardedCall();
    error ZeroAmount();
    error BalanceChangeMismatch(address asset, uint256 expected, uint256 received);
    error InsufficientUnclaimedBacking(address asset, uint256 requested, uint256 available);
    error ClaimsExceedBacked(address asset, uint256 claims, uint256 backed);
    error ClaimExceedsClaims(address asset, uint256 requested, uint256 claims);
    error BalanceBelowBacked(address asset, uint256 balance, uint256 backed);
    error BalanceDecreased(address asset, uint256 before, uint256 current);

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    modifier onlyGuarded() {
        if (!_entered) revert NotInGuardedCall();
        _;
    }

    constructor() {
        HOME_CHAIN_ID = block.chainid;
    }

    /// @notice Value of `asset` on the home chain that is backed and not reserved for open claims.
    function unclaimedBacking(address asset) public view returns (uint256) {
        return backed[HOME_CHAIN_ID][asset] - claims[HOME_CHAIN_ID][asset];
    }

    /// @dev Pulls `amount` and credits the measured balance change. Tokens whose balance change differs from the
    ///      stated amount (fee-on-transfer, rebasing) are rejected (ADR-0003).
    function _pullDeposit(address asset, address from, uint256 amount) internal onlyGuarded returns (uint256 received) {
        if (amount == 0) revert ZeroAmount();
        uint256 balanceBefore = _balanceOf(asset);
        asset.safeTransferFrom(from, address(this), amount);
        received = _balanceOf(asset) - balanceBefore;
        if (received != amount) revert BalanceChangeMismatch(asset, amount, received);
        backed[HOME_CHAIN_ID][asset] += received;
        _checkInvariants(asset);
    }

    /// @dev Debits `backed` before any value leaves (withdrawal, value sent to execution, fee paid out), then sends it.
    function _pushOutflow(address asset, address to, uint256 amount) internal onlyGuarded {
        if (amount == 0) revert ZeroAmount();
        uint256 available = unclaimedBacking(asset);
        if (amount > available) revert InsufficientUnclaimedBacking(asset, amount, available);
        backed[HOME_CHAIN_ID][asset] -= amount;
        asset.safeTransfer(to, amount);
        _checkInvariants(asset);
    }

    /// @dev Credits the output an execution returned, measured against a balance snapshot taken before it ran.
    function _recordExecutionReturn(address asset, uint256 balanceBefore)
        internal
        onlyGuarded
        returns (uint256 actualOut)
    {
        uint256 current = _balanceOf(asset);
        if (current < balanceBefore) revert BalanceDecreased(asset, balanceBefore, current);
        actualOut = current - balanceBefore;
        backed[HOME_CHAIN_ID][asset] += actualOut;
        _checkInvariants(asset);
    }

    /// @dev Reserves backed output of a batch for later claim proofs.
    function _recordClaimable(address asset, uint256 amount) internal onlyGuarded {
        claims[HOME_CHAIN_ID][asset] += amount;
        _checkInvariants(asset);
    }

    /// @dev A claim proof turned `amount` of reserved output into notes; the value stays backed in the pool.
    function _recordClaimed(address asset, uint256 amount) internal onlyGuarded {
        uint256 open = claims[HOME_CHAIN_ID][asset];
        if (amount > open) revert ClaimExceedsClaims(asset, amount, open);
        claims[HOME_CHAIN_ID][asset] = open - amount;
        _checkInvariants(asset);
    }

    function _balanceOf(address asset) internal view returns (uint256) {
        if (asset.code.length == 0) revert SafeTransfer.TokenCallFailed(asset);
        return IERC20Minimal(asset).balanceOf(address(this));
    }

    function _checkInvariants(address asset) private {
        uint256 b = backed[HOME_CHAIN_ID][asset];
        uint256 c = claims[HOME_CHAIN_ID][asset];
        if (c > b) revert ClaimsExceedBacked(asset, c, b);
        uint256 balance = _balanceOf(asset);
        if (balance < b) revert BalanceBelowBacked(asset, balance, b);
        emit BackingChanged(HOME_CHAIN_ID, asset, b, c);
    }
}
