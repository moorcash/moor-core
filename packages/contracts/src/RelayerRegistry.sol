// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "./interfaces/IERC20Minimal.sol";
import {SafeTransfer} from "./libraries/SafeTransfer.sol";

/// @title RelayerRegistry: where relayers list themselves and stake
/// @notice One registry, deployed on Robinhood Chain, lists the relayers for every chain MOOR serves. A relayer
///         registers the URL where clients send proofs and stakes `stakeToken`. A relayer is active while its stake is
///         at least `minStake`. Staking is a listing condition that clients check: the app reads this registry and
///         offers only active relayers. Vaults on other chains never read it, so there is no bridge and no
///         certificate, and a proof is valid whoever submits it.
///
///         Stake is never slashed. The misbehaviour that matters for a relayer (logging client IP addresses,
///         delaying or dropping proofs) cannot be proven on chain, so any slashing rule would need someone trusted to
///         judge it. Stake is a cost of listing, and clients that see a relayer misbehave stop using it.
///
///         Unstaking waits `unstakeDelay`, so a relayer cannot drop below the listing condition and leave with its
///         stake in the same moment, and clients have time to refresh their view of who is active. Stake moved to
///         pending stops counting at once.
/// @dev No owner, admin, pause, upgrade, sweep, recovery or slashing path, and no setter: token, minimum stake and
///      delay are fixed in the constructor. Every relayer is `msg.sender` and only moves its own stake. Deposits
///      credit the balance increase this contract sees, so a fee-on-transfer token credits what arrived. Tokens sent
///      here directly, outside `register` or `stake`, are credited to nobody and stay here.
contract RelayerRegistry {
    using SafeTransfer for address;

    struct Relayer {
        string url;
        uint256 staked;
        uint256 pending;
        uint64 unlockAt;
        bool registered;
    }

    uint256 public constant MIN_URL_LENGTH = 1;
    uint256 public constant MAX_URL_LENGTH = 256;
    uint64 public constant MAX_UNSTAKE_DELAY = 90 days;

    IERC20Minimal public immutable stakeToken;
    uint256 public immutable minStake;
    uint64 public immutable unstakeDelay;

    mapping(address relayer => Relayer) private _relayers;
    /// @dev Append-only, in registration order. Entries are never removed; clients filter with `isActive`.
    address[] private _relayerList;

    /// @dev Transient (EIP-1153): set only for the duration of a call into this contract.
    bool private transient _entered;

    event Registered(address indexed relayer, string url);
    event Staked(address indexed relayer, uint256 amount, uint256 staked);
    event UrlUpdated(address indexed relayer, string url);
    event UnstakeRequested(address indexed relayer, uint256 amount, uint256 pending, uint64 unlockAt);
    event UnstakeCancelled(address indexed relayer, uint256 amount, uint256 staked);
    event Withdrawn(address indexed relayer, uint256 amount);

    error Reentrancy();
    error InvalidToken(address token);
    error ZeroMinStake();
    error InvalidUnstakeDelay(uint64 delay);
    error AlreadyRegistered(address relayer);
    error NotRegistered(address relayer);
    error InvalidUrl();
    error ZeroAmount();
    error NothingReceived();
    error InsufficientStake(uint256 requested, uint256 staked);
    error NothingPending();
    error StillLocked(uint64 unlockAt);

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    modifier onlyRegistered() {
        if (!_relayers[msg.sender].registered) revert NotRegistered(msg.sender);
        _;
    }

    constructor(address stakeToken_, uint256 minStake_, uint64 unstakeDelay_) {
        if (stakeToken_ == address(0) || stakeToken_.code.length == 0) revert InvalidToken(stakeToken_);
        if (minStake_ == 0) revert ZeroMinStake();
        if (unstakeDelay_ == 0 || unstakeDelay_ > MAX_UNSTAKE_DELAY) revert InvalidUnstakeDelay(unstakeDelay_);
        stakeToken = IERC20Minimal(stakeToken_);
        minStake = minStake_;
        unstakeDelay = unstakeDelay_;
    }

    /// @notice Lists the caller with the URL clients send proofs to, and stakes `amount` (zero is allowed; the
    ///         relayer becomes active once its stake reaches `minStake`). Needs an allowance for `amount`.
    function register(string calldata url, uint256 amount) external nonReentrant {
        Relayer storage r = _relayers[msg.sender];
        if (r.registered) revert AlreadyRegistered(msg.sender);
        _checkUrl(url);
        r.registered = true;
        r.url = url;
        _relayerList.push(msg.sender);
        emit Registered(msg.sender, url);
        if (amount != 0) _deposit(r, amount);
    }

    /// @notice Adds `amount` to the caller's stake. Needs an allowance for `amount`.
    function stake(uint256 amount) external nonReentrant onlyRegistered {
        if (amount == 0) revert ZeroAmount();
        _deposit(_relayers[msg.sender], amount);
    }

    function setUrl(string calldata url) external nonReentrant onlyRegistered {
        _checkUrl(url);
        _relayers[msg.sender].url = url;
        emit UrlUpdated(msg.sender, url);
    }

    /// @notice Moves `amount` from stake to pending. The whole pending amount unlocks `unstakeDelay` from now, so a
    ///         second request restarts the timer for everything pending. If the remaining stake is below `minStake`
    ///         the relayer is inactive from this block.
    function requestUnstake(uint256 amount) external nonReentrant onlyRegistered {
        if (amount == 0) revert ZeroAmount();
        Relayer storage r = _relayers[msg.sender];
        if (amount > r.staked) revert InsufficientStake(amount, r.staked);
        r.staked -= amount;
        r.pending += amount;
        uint64 unlockAt = uint64(block.timestamp) + unstakeDelay;
        r.unlockAt = unlockAt;
        emit UnstakeRequested(msg.sender, amount, r.pending, unlockAt);
    }

    /// @notice Returns everything pending to stake.
    function cancelUnstake() external nonReentrant onlyRegistered {
        Relayer storage r = _relayers[msg.sender];
        uint256 amount = r.pending;
        if (amount == 0) revert NothingPending();
        r.pending = 0;
        r.unlockAt = 0;
        r.staked += amount;
        emit UnstakeCancelled(msg.sender, amount, r.staked);
    }

    /// @notice Sends everything pending to the caller once `unlockAt` is reached.
    function withdraw() external nonReentrant onlyRegistered {
        Relayer storage r = _relayers[msg.sender];
        uint256 amount = r.pending;
        if (amount == 0) revert NothingPending();
        if (block.timestamp < r.unlockAt) revert StillLocked(r.unlockAt);
        r.pending = 0;
        r.unlockAt = 0;
        emit Withdrawn(msg.sender, amount);
        address(stakeToken).safeTransfer(msg.sender, amount);
    }

    function isActive(address relayer) public view returns (bool) {
        Relayer storage r = _relayers[relayer];
        return r.registered && r.staked >= minStake;
    }

    function relayerInfo(address relayer) external view returns (Relayer memory) {
        return _relayers[relayer];
    }

    function relayerCount() external view returns (uint256) {
        return _relayerList.length;
    }

    function relayerAt(uint256 index) external view returns (address) {
        return _relayerList[index];
    }

    /// @notice Scans at most `limit` list entries starting at `offset` and returns the active ones among them, so a
    ///         page can be shorter than `limit`. Continue from `offset + limit` until it reaches `relayerCount()`.
    function activeRelayers(uint256 offset, uint256 limit) external view returns (address[] memory active) {
        uint256 total = _relayerList.length;
        if (offset >= total) return active;
        uint256 end = limit > total - offset ? total : offset + limit;
        active = new address[](end - offset);
        uint256 found;
        for (uint256 i = offset; i < end; ++i) {
            address relayer = _relayerList[i];
            if (isActive(relayer)) active[found++] = relayer;
        }
        assembly ("memory-safe") {
            mstore(active, found)
        }
    }

    /// @dev Credits the balance increase rather than `amount`, so a token that takes a cut in transit cannot leave
    ///      stake that this contract does not hold.
    function _deposit(Relayer storage r, uint256 amount) private {
        address token = address(stakeToken);
        uint256 before = IERC20Minimal(token).balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20Minimal(token).balanceOf(address(this)) - before;
        if (received == 0) revert NothingReceived();
        r.staked += received;
        emit Staked(msg.sender, received, r.staked);
    }

    /// @dev Length bounds and printable ASCII without spaces, which covers any encoded URL. The scheme (https) is
    ///      left to clients.
    function _checkUrl(string calldata url) private pure {
        bytes calldata b = bytes(url);
        if (b.length < MIN_URL_LENGTH || b.length > MAX_URL_LENGTH) revert InvalidUrl();
        for (uint256 i; i < b.length; ++i) {
            bytes1 c = b[i];
            if (c < 0x21 || c > 0x7e) revert InvalidUrl();
        }
    }
}
