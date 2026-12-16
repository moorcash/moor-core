// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IGovernanceToken} from "../interfaces/IGovernanceToken.sol";
import {SafeTransfer} from "../libraries/SafeTransfer.sol";

/// @title Governance: MOOR token holders lock tokens to vote on upgrades and parameter changes (ADR-0046)
/// @notice The only address that can upgrade the Pool, each Vault, the RelayerRegistry and the RelayRouter. It acts
///         only by executing a proposal that passed a vote and then waited out a timelock.
///
///         Voting power is MOOR locked in this contract (G2). A vote counts the voter's whole locked balance at the
///         moment it is cast, and every token behind it stays locked until that proposal's vote ends, so the same
///         token cannot be moved to another address to vote again, and a flash loan cannot vote because it could not
///         be repaid in the same transaction. A voter may vote again while the vote is open; the new vote replaces the
///         old one with the balance locked then.
///
///         A proposal is a description (its title and text) and a list of up to 16 calls, which may be empty for a
///         proposal that only asks holders' opinion. Its author must hold at least `proposalThresholdBps` of the token
///         supply locked here (0.1% at deployment) and stays locked until its vote ends. The vote lasts `votingPeriod`
///         (5 days).
///         It passes when votes for exceed votes against and all votes cast reach `quorumBps` of the supply (10%),
///         both shares of the supply when the proposal was made. A passed proposal waits `timelockDelay` (7 days)
///         after the vote, so anyone who disagrees can withdraw first, and then anyone may execute it within
///         `EXECUTION_WINDOW`; after that it expires. A voter may attach a comment of up to 1,000 bytes to a vote;
///         it is only logged.
///
///         Before the token exists (G4): deployed with no token, it accepts no lock and no proposal, so nobody can
///         upgrade anything. `tokenSetter`, the deployer, may set the token exactly once; from then on only a passed
///         proposal, executed here as a call to this contract, can change the token or the parameters.
/// @dev Not upgradeable: it is the root of every upgrade right. Locked balances are kept per token, so a token
///      changed by a proposal never strands tokens locked earlier; they are unlocked from the old token's balance.
///      Proposals carry no native value. Burned MOOR sent to the dead address still counts in `totalSupply`, which
///      makes the thresholds stricter, never looser.
contract Governance {
    using SafeTransfer for address;

    struct Parameters {
        /// Share of the supply a proposer must have locked, in basis points.
        uint16 proposalThresholdBps;
        /// Share of the supply that must vote (for and against together), in basis points.
        uint16 quorumBps;
        /// Seconds a vote stays open.
        uint32 votingPeriod;
        /// Seconds a passed proposal waits after its vote before it can execute.
        uint32 timelockDelay;
    }

    struct Proposal {
        address proposer;
        /// The token whose locked balances vote on this proposal.
        IGovernanceToken token;
        /// Last timestamp at which a vote is accepted.
        uint64 voteEnd;
        /// First timestamp at which a passed proposal can execute.
        uint64 executableAt;
        bool executed;
        /// Votes (for plus against) needed, fixed when the proposal was made.
        uint256 quorum;
        uint256 forVotes;
        uint256 againstVotes;
        /// keccak256(abi.encode(targets, calldatas)).
        bytes32 actionsHash;
    }

    struct Receipt {
        bool hasVoted;
        bool support;
        uint256 votes;
    }

    enum ProposalState {
        None,
        Active,
        Defeated,
        Timelocked,
        Executable,
        Expired,
        Executed
    }

    uint256 public constant BPS = 10_000;
    /// @notice How long a proposal stays executable once its timelock ends.
    uint64 public constant EXECUTION_WINDOW = 7 days;
    uint256 public constant MAX_ACTIONS = 16;
    /// @notice Longest comment a vote can carry, in bytes, so a comment's log stays bounded.
    uint256 public constant MAX_COMMENT_LENGTH = 1_000;
    uint32 public constant MIN_VOTING_PERIOD = 1 days;
    uint32 public constant MAX_VOTING_PERIOD = 30 days;
    uint32 public constant MIN_TIMELOCK_DELAY = 2 days;
    uint32 public constant MAX_TIMELOCK_DELAY = 90 days;

    /// @notice The one address that may set the token, once, while none is set.
    address public immutable tokenSetter;

    /// @notice The MOOR token; zero until it is set, and while it is zero nothing can be locked or proposed.
    IGovernanceToken public token;
    Parameters private _parameters;
    uint256 public proposalCount;
    mapping(uint256 id => Proposal) private _proposals;
    mapping(uint256 id => mapping(address voter => Receipt)) private _receipts;
    mapping(IGovernanceToken token => mapping(address account => uint256)) private _locked;
    /// @notice When each account's locked tokens can next be unlocked: the latest end of a vote it made or cast.
    mapping(address account => uint64) public unlockAt;

    /// @dev Transient (EIP-1153): set while a lock, an unlock or an execution runs.
    bool private transient _entered;

    event TokenSet(IGovernanceToken indexed token);
    event ParametersSet(uint16 proposalThresholdBps, uint16 quorumBps, uint32 votingPeriod, uint32 timelockDelay);
    event Locked(address indexed account, IGovernanceToken indexed token, uint256 amount, uint256 locked);
    event Unlocked(address indexed account, IGovernanceToken indexed token, uint256 amount, uint256 locked);
    event ProposalCreated(
        uint256 indexed id,
        address indexed proposer,
        address[] targets,
        bytes[] calldatas,
        string description,
        uint64 voteEnd,
        uint64 executableAt,
        uint256 quorum
    );
    event VoteCast(uint256 indexed id, address indexed voter, bool support, uint256 votes);
    /// @notice Emitted right after the `VoteCast` it belongs to.
    event VoteComment(uint256 indexed id, address indexed voter, string comment);
    event ProposalExecuted(uint256 indexed id);

    error Reentrancy();
    error OnlyGovernance();
    error TokenAlreadySet();
    error NoToken();
    error InvalidToken(address token);
    error InvalidParameters();
    error ZeroAmount();
    error NothingReceived();
    error InsufficientLocked(uint256 requested, uint256 locked);
    error StillLocked(uint64 unlockAt);
    error InvalidActions();
    error BelowProposalThreshold(uint256 locked, uint256 threshold);
    error UnknownProposal(uint256 id);
    error VotingClosed(uint256 id);
    error NoVotes();
    error NotExecutable(uint256 id, ProposalState state);
    error ActionsMismatch();
    error ActionFailed(uint256 index);
    error CommentTooLong(uint256 length);

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    modifier onlySelf() {
        if (msg.sender != address(this)) revert OnlyGovernance();
        _;
    }

    /// @param tokenSetter_ The one address that may set the token, once (the deployer).
    constructor(address tokenSetter_) {
        tokenSetter = tokenSetter_;
        _setParameters(
            Parameters({proposalThresholdBps: 10, quorumBps: 1_000, votingPeriod: 5 days, timelockDelay: 7 days})
        );
    }

    /// @notice Sets the token: once by `tokenSetter` while none is set, otherwise only by a passed proposal.
    function setToken(IGovernanceToken newToken) external {
        if (msg.sender != address(this)) {
            if (msg.sender != tokenSetter) revert OnlyGovernance();
            if (address(token) != address(0)) revert TokenAlreadySet();
        }
        if (address(newToken).code.length == 0) revert InvalidToken(address(newToken));
        token = newToken;
        emit TokenSet(newToken);
    }

    /// @notice Changes the voting rules; only a passed proposal can call it.
    function setParameters(Parameters calldata parameters_) external onlySelf {
        _setParameters(parameters_);
    }

    /// @notice Locks `amount` of the current token from the caller. Needs an allowance; credits what arrived.
    function lock(uint256 amount) external nonReentrant {
        IGovernanceToken current = token;
        if (address(current) == address(0)) revert NoToken();
        if (amount == 0) revert ZeroAmount();
        uint256 before = current.balanceOf(address(this));
        address(current).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = current.balanceOf(address(this)) - before;
        if (received == 0) revert NothingReceived();
        uint256 locked = _locked[current][msg.sender] + received;
        _locked[current][msg.sender] = locked;
        emit Locked(msg.sender, current, received, locked);
    }

    /// @notice Returns `amount` of `lockedToken` to the caller once every vote it made or cast has ended.
    function unlock(IGovernanceToken lockedToken, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint64 until = unlockAt[msg.sender];
        if (block.timestamp <= until) revert StillLocked(until);
        uint256 locked = _locked[lockedToken][msg.sender];
        if (amount > locked) revert InsufficientLocked(amount, locked);
        locked -= amount;
        _locked[lockedToken][msg.sender] = locked;
        emit Unlocked(msg.sender, lockedToken, amount, locked);
        address(lockedToken).safeTransfer(msg.sender, amount);
    }

    /// @notice Proposes calls for this contract to make if the vote passes; with no calls, the proposal only records
    ///         holders' opinion of its description. The caller's locked balance of the token must reach the proposal
    ///         threshold; it stays locked until the vote ends.
    /// @return id The new proposal's id, counted from 1.
    function propose(address[] calldata targets, bytes[] calldata calldatas, string calldata description)
        external
        returns (uint256 id)
    {
        IGovernanceToken current = token;
        if (address(current) == address(0)) revert NoToken();
        uint256 count = targets.length;
        if (count > MAX_ACTIONS || count != calldatas.length) revert InvalidActions();
        id = _createProposal(current, keccak256(abi.encode(targets, calldatas)));
        Proposal storage p = _proposals[id];
        emit ProposalCreated(id, msg.sender, targets, calldatas, description, p.voteEnd, p.executableAt, p.quorum);
    }

    /// @notice Votes for or against an open proposal with the caller's whole locked balance of the proposal's token,
    ///         replacing any earlier vote of the caller on it. Those tokens stay locked until the vote ends.
    function castVote(uint256 id, bool support) external {
        _castVote(id, support);
    }

    /// @notice `castVote` with a comment, logged in `VoteComment`. An empty comment logs nothing. Voting again
    ///         replaces the vote, not an earlier comment, which stays in the logs.
    function castVoteWithComment(uint256 id, bool support, string calldata comment) external {
        uint256 length = bytes(comment).length;
        if (length > MAX_COMMENT_LENGTH) revert CommentTooLong(length);
        _castVote(id, support);
        if (length != 0) emit VoteComment(id, msg.sender, comment);
    }

    /// @notice Makes a passed proposal's calls once its timelock has ended. Anyone may call it. Reverts as a whole if
    ///         any call reverts. A proposal with no calls is only marked executed.
    function execute(uint256 id, address[] calldata targets, bytes[] calldata calldatas) external nonReentrant {
        ProposalState current = state(id);
        if (current != ProposalState.Executable) revert NotExecutable(id, current);
        Proposal storage p = _proposals[id];
        if (keccak256(abi.encode(targets, calldatas)) != p.actionsHash) revert ActionsMismatch();
        p.executed = true;
        for (uint256 i; i < targets.length; ++i) {
            (bool ok, bytes memory ret) = targets[i].call(calldatas[i]);
            if (!ok) {
                if (ret.length == 0) revert ActionFailed(i);
                assembly ("memory-safe") {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
        emit ProposalExecuted(id);
    }

    function state(uint256 id) public view returns (ProposalState) {
        Proposal storage p = _proposals[id];
        if (p.voteEnd == 0) return ProposalState.None;
        if (p.executed) return ProposalState.Executed;
        if (block.timestamp <= p.voteEnd) return ProposalState.Active;
        if (!_passed(p)) return ProposalState.Defeated;
        if (block.timestamp < p.executableAt) return ProposalState.Timelocked;
        if (block.timestamp < uint256(p.executableAt) + EXECUTION_WINDOW) return ProposalState.Executable;
        return ProposalState.Expired;
    }

    function proposal(uint256 id) external view returns (Proposal memory) {
        return _proposals[id];
    }

    function receipt(uint256 id, address voter) external view returns (Receipt memory) {
        return _receipts[id][voter];
    }

    function parameters() external view returns (Parameters memory) {
        return _parameters;
    }

    /// @notice `account`'s locked balance of `lockedToken`.
    function lockedBalance(IGovernanceToken lockedToken, address account) external view returns (uint256) {
        return _locked[lockedToken][account];
    }

    function _castVote(uint256 id, bool support) private {
        Proposal storage p = _proposals[id];
        if (p.voteEnd == 0) revert UnknownProposal(id);
        if (block.timestamp > p.voteEnd) revert VotingClosed(id);
        uint256 votes = _locked[p.token][msg.sender];
        if (votes == 0) revert NoVotes();

        Receipt storage r = _receipts[id][msg.sender];
        if (r.hasVoted) {
            if (r.support) p.forVotes -= r.votes;
            else p.againstVotes -= r.votes;
        }
        if (support) p.forVotes += votes;
        else p.againstVotes += votes;
        r.hasVoted = true;
        r.support = support;
        r.votes = votes;
        _extendLock(msg.sender, p.voteEnd);
        emit VoteCast(id, msg.sender, support, votes);
    }

    /// @dev Checks the caller's locked balance against the threshold, stores the proposal and locks the caller until
    ///      its vote ends.
    function _createProposal(IGovernanceToken current, bytes32 actionsHash) private returns (uint256 id) {
        Parameters memory params = _parameters;
        uint256 supply = current.totalSupply();
        uint256 threshold = _share(supply, params.proposalThresholdBps);
        uint256 locked = _locked[current][msg.sender];
        if (locked == 0 || locked < threshold) revert BelowProposalThreshold(locked, threshold);

        uint64 voteEnd = uint64(block.timestamp) + params.votingPeriod;
        id = ++proposalCount;
        Proposal storage p = _proposals[id];
        p.proposer = msg.sender;
        p.token = current;
        p.voteEnd = voteEnd;
        p.executableAt = voteEnd + params.timelockDelay;
        p.quorum = _share(supply, params.quorumBps);
        p.actionsHash = actionsHash;
        _extendLock(msg.sender, voteEnd);
    }

    function _passed(Proposal storage p) private view returns (bool) {
        uint256 forVotes = p.forVotes;
        uint256 againstVotes = p.againstVotes;
        return forVotes > againstVotes && forVotes + againstVotes >= p.quorum;
    }

    function _extendLock(address account, uint64 until) private {
        if (unlockAt[account] < until) unlockAt[account] = until;
    }

    function _setParameters(Parameters memory p) private {
        if (p.proposalThresholdBps == 0 || p.proposalThresholdBps > BPS) revert InvalidParameters();
        if (p.quorumBps == 0 || p.quorumBps > BPS) revert InvalidParameters();
        if (p.votingPeriod < MIN_VOTING_PERIOD || p.votingPeriod > MAX_VOTING_PERIOD) revert InvalidParameters();
        if (p.timelockDelay < MIN_TIMELOCK_DELAY || p.timelockDelay > MAX_TIMELOCK_DELAY) revert InvalidParameters();
        _parameters = p;
        emit ParametersSet(p.proposalThresholdBps, p.quorumBps, p.votingPeriod, p.timelockDelay);
    }

    /// @dev `bps` of `supply`, rounded up, so a threshold is never below its share.
    function _share(uint256 supply, uint16 bps) private pure returns (uint256) {
        return (supply * bps + BPS - 1) / BPS;
    }
}
