// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Governance} from "../../src/governance/Governance.sol";
import {IGovernanceToken} from "../../src/interfaces/IGovernanceToken.sol";
import {CallRecorder, FlashVoter, MockGovernanceToken} from "../mocks/GovernanceMocks.sol";

/// @notice ADR-0046 G2 to G4: votes by locking, the 0.1% / 5-day / 10% / 7-day rules, no use before the token, text-only
///         proposals and vote comments.
contract GovernanceTest is Test {
    uint256 internal constant SUPPLY = 1_000_000e18;

    Governance internal governance;
    MockGovernanceToken internal token;
    CallRecorder internal recorder;
    address internal deployer = makeAddr("deployer");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    function setUp() public {
        governance = new Governance(deployer);
        token = new MockGovernanceToken();
        recorder = new CallRecorder();
        token.mintSupply(alice, SUPPLY * 20 / 100);
        token.mintSupply(bob, SUPPLY * 5 / 100);
        token.mintSupply(carol, SUPPLY * 75 / 100);
    }

    // ---------------------------------------------------------------- before the token (G4)

    function test_startsWithNoTokenAndTheRulingsParameters() public view {
        assertEq(address(governance.token()), address(0));
        assertEq(governance.tokenSetter(), deployer);
        Governance.Parameters memory p = governance.parameters();
        assertEq(p.proposalThresholdBps, 10);
        assertEq(p.quorumBps, 1_000);
        assertEq(p.votingPeriod, 5 days);
        assertEq(p.timelockDelay, 7 days);
    }

    function test_withoutATokenNothingCanBeLockedOrProposed() public {
        vm.prank(alice);
        vm.expectRevert(Governance.NoToken.selector);
        governance.lock(1);
        (address[] memory targets, bytes[] memory calls) = _recordCall();
        vm.prank(alice);
        vm.expectRevert(Governance.NoToken.selector);
        governance.propose(targets, calls, "");
    }

    function test_onlyTheSetterSetsTheTokenAndOnlyOnce() public {
        vm.prank(alice);
        vm.expectRevert(Governance.OnlyGovernance.selector);
        governance.setToken(_token());

        vm.prank(deployer);
        vm.expectRevert(abi.encodeWithSelector(Governance.InvalidToken.selector, alice));
        governance.setToken(IGovernanceToken(alice));

        vm.prank(deployer);
        governance.setToken(_token());
        assertEq(address(governance.token()), address(token));

        MockGovernanceToken other = new MockGovernanceToken();
        vm.prank(deployer);
        vm.expectRevert(Governance.TokenAlreadySet.selector);
        governance.setToken(IGovernanceToken(address(other)));
    }

    function test_parametersChangeOnlyThroughAProposal() public {
        Governance.Parameters memory p = governance.parameters();
        vm.prank(deployer);
        vm.expectRevert(Governance.OnlyGovernance.selector);
        governance.setParameters(p);
    }

    // ---------------------------------------------------------------- locking (G2)

    function test_lockAndUnlockWithNoVote() public {
        _setToken();
        _lock(alice, 100e18);
        assertEq(governance.lockedBalance(_token(), alice), 100e18);
        vm.prank(alice);
        governance.unlock(_token(), 40e18);
        assertEq(governance.lockedBalance(_token(), alice), 60e18);
        assertEq(token.balanceOf(alice), SUPPLY * 20 / 100 - 60e18);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Governance.InsufficientLocked.selector, 61e18, 60e18));
        governance.unlock(_token(), 61e18);
    }

    function test_votedTokensStayLockedUntilTheVoteEnds() public {
        uint256 id = _proposeAsAlice();
        _lock(bob, 1e18);
        vm.prank(bob);
        governance.castVote(id, true);
        uint64 voteEnd = governance.proposal(id).voteEnd;

        vm.warp(voteEnd);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Governance.StillLocked.selector, voteEnd));
        governance.unlock(_token(), 1e18);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Governance.StillLocked.selector, voteEnd));
        governance.unlock(_token(), 1e18);

        vm.warp(uint256(voteEnd) + 1);
        vm.prank(bob);
        governance.unlock(_token(), 1e18);
    }

    function test_aFlashLoanCannotVote() public {
        uint256 id = _proposeAsAlice();
        FlashVoter flash = new FlashVoter();
        vm.expectRevert(
            abi.encodeWithSelector(Governance.StillLocked.selector, uint64(governance.proposal(id).voteEnd))
        );
        flash.borrowVoteAndRepay(governance, token, id, SUPPLY);
    }

    /// @dev Bob votes, cannot unlock to hand the tokens to Carol, so the same tokens never count twice.
    function test_theSameTokensCannotVoteTwiceThroughAnotherAddress() public {
        uint256 id = _proposeAsAlice();
        _lock(bob, 50_000e18);
        vm.prank(bob);
        governance.castVote(id, false);
        vm.prank(bob);
        vm.expectRevert();
        governance.unlock(_token(), 50_000e18);
        assertEq(governance.proposal(id).againstVotes, 50_000e18);
    }

    function test_aNewVoteReplacesTheOldOne() public {
        uint256 id = _proposeAsAlice();
        _lock(bob, 10e18);
        vm.prank(bob);
        governance.castVote(id, false);
        _lock(bob, 5e18);
        vm.prank(bob);
        governance.castVote(id, true);
        Governance.Proposal memory p = governance.proposal(id);
        assertEq(p.againstVotes, 0);
        assertEq(p.forVotes, 15e18);
        Governance.Receipt memory r = governance.receipt(id, bob);
        assertTrue(r.hasVoted && r.support);
        assertEq(r.votes, 15e18);
    }

    function test_votingNeedsLockedTokensAndAnOpenVote() public {
        uint256 id = _proposeAsAlice();
        vm.prank(bob);
        vm.expectRevert(Governance.NoVotes.selector);
        governance.castVote(id, true);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Governance.UnknownProposal.selector, id + 1));
        governance.castVote(id + 1, true);

        _lock(bob, 1e18);
        vm.warp(uint256(governance.proposal(id).voteEnd) + 1);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Governance.VotingClosed.selector, id));
        governance.castVote(id, true);
    }

    // ---------------------------------------------------------------- proposals (G3)

    function test_proposingNeedsATenthOfAPercentOfSupplyLocked() public {
        _setToken();
        uint256 threshold = SUPPLY / 1_000;
        _lock(alice, threshold - 1);
        (address[] memory targets, bytes[] memory calls) = _recordCall();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Governance.BelowProposalThreshold.selector, threshold - 1, threshold));
        governance.propose(targets, calls, "");

        _lock(alice, 1);
        vm.prank(alice);
        uint256 id = governance.propose(targets, calls, "record");
        Governance.Proposal memory p = governance.proposal(id);
        assertEq(p.proposer, alice);
        assertEq(p.voteEnd, block.timestamp + 5 days);
        assertEq(p.executableAt, block.timestamp + 12 days);
        assertEq(p.quorum, SUPPLY / 10);
        assertEq(governance.unlockAt(alice), p.voteEnd);
    }

    function test_proposalsNeedAtMostSixteenMatchingActions() public {
        _setToken();
        _lock(alice, SUPPLY / 100);
        vm.startPrank(alice);
        vm.expectRevert(Governance.InvalidActions.selector);
        governance.propose(new address[](0), new bytes[](1), "");
        vm.expectRevert(Governance.InvalidActions.selector);
        governance.propose(new address[](1), new bytes[](2), "");
        vm.expectRevert(Governance.InvalidActions.selector);
        governance.propose(new address[](17), new bytes[](17), "");
        vm.stopPrank();
    }

    function test_aPassedProposalWaitsSevenDaysThenAnyoneExecutesIt() public {
        uint256 id = _proposeAsAlice();
        _lock(carol, SUPPLY / 10);
        vm.prank(carol);
        governance.castVote(id, true);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Active));

        Governance.Proposal memory p = governance.proposal(id);
        vm.warp(uint256(p.voteEnd) + 1);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Timelocked));
        (address[] memory targets, bytes[] memory calls) = _recordCall();
        vm.expectRevert(
            abi.encodeWithSelector(Governance.NotExecutable.selector, id, Governance.ProposalState.Timelocked)
        );
        governance.execute(id, targets, calls);

        vm.warp(p.executableAt);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Executable));
        vm.expectRevert(Governance.ActionsMismatch.selector);
        governance.execute(id, targets, new bytes[](1));

        vm.prank(bob);
        governance.execute(id, targets, calls);
        assertEq(recorder.lastCaller(), address(governance));
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Executed));
        vm.expectRevert(
            abi.encodeWithSelector(Governance.NotExecutable.selector, id, Governance.ProposalState.Executed)
        );
        governance.execute(id, targets, calls);
    }

    function test_aTextOnlyProposalIsVotedOnAndExecutedWithNoCalls() public {
        _setToken();
        _lock(alice, SUPPLY / 100);
        address[] memory noTargets = new address[](0);
        bytes[] memory noCalls = new bytes[](0);
        string memory text = "Add BNB Chain next\n\nA title, then the reasons, as the app writes them.";
        vm.expectEmit(address(governance));
        emit Governance.ProposalCreated(
            1,
            alice,
            noTargets,
            noCalls,
            text,
            uint64(block.timestamp + 5 days),
            uint64(block.timestamp + 12 days),
            SUPPLY / 10
        );
        vm.prank(alice);
        uint256 id = governance.propose(noTargets, noCalls, text);
        assertEq(governance.proposal(id).actionsHash, keccak256(abi.encode(noTargets, noCalls)));

        _lock(carol, SUPPLY / 10);
        vm.prank(carol);
        governance.castVote(id, true);
        Governance.Proposal memory p = governance.proposal(id);
        vm.warp(p.executableAt);
        (address[] memory targets, bytes[] memory calls) = _recordCall();
        vm.expectRevert(Governance.ActionsMismatch.selector);
        governance.execute(id, targets, calls);

        vm.expectEmit(address(governance));
        emit Governance.ProposalExecuted(id);
        vm.prank(bob);
        governance.execute(id, noTargets, noCalls);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Executed));
        assertEq(recorder.lastCaller(), address(0));
    }

    function test_aTextOnlyProposalBelowQuorumIsDefeated() public {
        _setToken();
        _lock(alice, SUPPLY / 100);
        vm.prank(alice);
        uint256 id = governance.propose(new address[](0), new bytes[](0), "Signal only");
        vm.prank(alice);
        governance.castVote(id, true);
        vm.warp(uint256(governance.proposal(id).voteEnd) + 1);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Defeated));
    }

    // ---------------------------------------------------------------- comments

    function test_aVoteCanCarryAComment() public {
        uint256 id = _proposeAsAlice();
        _lock(bob, SUPPLY / 20);
        vm.expectEmit(address(governance));
        emit Governance.VoteCast(id, bob, false, SUPPLY / 20);
        vm.expectEmit(address(governance));
        emit Governance.VoteComment(id, bob, "Too soon: wait for the review.");
        vm.prank(bob);
        governance.castVoteWithComment(id, false, "Too soon: wait for the review.");
        assertEq(governance.proposal(id).againstVotes, SUPPLY / 20);

        // Changing the vote with a new comment counts the votes once and logs the new comment.
        vm.expectEmit(address(governance));
        emit Governance.VoteComment(id, bob, "Convinced by the thread.");
        vm.prank(bob);
        governance.castVoteWithComment(id, true, "Convinced by the thread.");
        Governance.Proposal memory p = governance.proposal(id);
        assertEq(p.forVotes, SUPPLY / 20);
        assertEq(p.againstVotes, 0);
    }

    function test_anEmptyCommentLogsOnlyTheVote() public {
        uint256 id = _proposeAsAlice();
        _lock(bob, SUPPLY / 20);
        vm.recordLogs();
        vm.prank(bob);
        governance.castVoteWithComment(id, true, "");
        assertEq(vm.getRecordedLogs().length, 1);
        assertEq(governance.proposal(id).forVotes, SUPPLY / 20);
    }

    function test_aCommentIsAtMostAThousandBytes() public {
        uint256 id = _proposeAsAlice();
        _lock(bob, SUPPLY / 20);
        string memory longest = string(new bytes(governance.MAX_COMMENT_LENGTH()));
        string memory tooLong = string(new bytes(governance.MAX_COMMENT_LENGTH() + 1));
        vm.startPrank(bob);
        vm.expectRevert(abi.encodeWithSelector(Governance.CommentTooLong.selector, 1_001));
        governance.castVoteWithComment(id, true, tooLong);
        governance.castVoteWithComment(id, true, longest);
        vm.stopPrank();
        assertEq(governance.proposal(id).forVotes, SUPPLY / 20);
    }

    function test_aCommentFollowsTheVotingRules() public {
        uint256 id = _proposeAsAlice();
        vm.prank(bob);
        vm.expectRevert(Governance.NoVotes.selector);
        governance.castVoteWithComment(id, true, "no tokens locked");
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Governance.UnknownProposal.selector, id + 1));
        governance.castVoteWithComment(id + 1, true, "no such proposal");
        _lock(bob, SUPPLY / 20);
        vm.warp(uint256(governance.proposal(id).voteEnd) + 1);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Governance.VotingClosed.selector, id));
        governance.castVoteWithComment(id, true, "too late");
    }

    function test_belowQuorumIsDefeated() public {
        uint256 id = _proposeAsAlice();
        _lock(carol, SUPPLY / 10 - 1);
        vm.prank(carol);
        governance.castVote(id, true);
        vm.warp(uint256(governance.proposal(id).voteEnd) + 1);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Defeated));
    }

    /// @dev Votes against count toward the quorum; a tie fails.
    function test_aTieIsDefeatedAndAgainstVotesCountTowardQuorum() public {
        uint256 id = _proposeAsAlice();
        _lock(bob, SUPPLY / 20);
        _lock(carol, SUPPLY / 20);
        vm.prank(bob);
        governance.castVote(id, true);
        vm.prank(carol);
        governance.castVote(id, false);
        vm.warp(uint256(governance.proposal(id).voteEnd) + 1);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Defeated));
    }

    function test_moreAgainstThanForIsDefeated() public {
        uint256 id = _proposeAsAlice();
        _lock(bob, SUPPLY / 20);
        _lock(carol, SUPPLY / 10);
        vm.prank(bob);
        governance.castVote(id, true);
        vm.prank(carol);
        governance.castVote(id, false);
        vm.warp(uint256(governance.proposal(id).voteEnd) + 1);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Defeated));
    }

    function test_aPassedProposalExpiresAfterItsWindow() public {
        uint256 id = _proposeAsAlice();
        _lock(carol, SUPPLY / 10);
        vm.prank(carol);
        governance.castVote(id, true);
        vm.warp(uint256(governance.proposal(id).executableAt) + governance.EXECUTION_WINDOW());
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Expired));
    }

    function test_aFailingActionRevertsTheWholeExecution() public {
        _setToken();
        _lock(alice, SUPPLY / 10);
        address[] memory targets = new address[](2);
        bytes[] memory calls = new bytes[](2);
        targets[0] = address(recorder);
        calls[0] = abi.encodeCall(CallRecorder.record, ());
        targets[1] = address(recorder);
        calls[1] = abi.encodeCall(CallRecorder.fail, ());
        vm.prank(alice);
        uint256 id = governance.propose(targets, calls, "");
        vm.prank(alice);
        governance.castVote(id, true);
        vm.warp(governance.proposal(id).executableAt);
        vm.expectRevert("recorder failed");
        governance.execute(id, targets, calls);
        assertEq(recorder.calls(), 0);
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Executable));
    }

    function test_aProposalChangesTheParametersAndTheToken() public {
        _setToken();
        _lock(alice, SUPPLY / 10);
        MockGovernanceToken next = new MockGovernanceToken();
        address[] memory targets = new address[](2);
        bytes[] memory calls = new bytes[](2);
        targets[0] = address(governance);
        calls[0] = abi.encodeCall(
            Governance.setParameters,
            (Governance.Parameters({
                    proposalThresholdBps: 200, quorumBps: 2_000, votingPeriod: 3 days, timelockDelay: 30 days
                }))
        );
        targets[1] = address(governance);
        calls[1] = abi.encodeCall(Governance.setToken, (IGovernanceToken(address(next))));
        vm.prank(alice);
        uint256 id = governance.propose(targets, calls, "");
        vm.prank(alice);
        governance.castVote(id, true);
        vm.warp(governance.proposal(id).executableAt);
        governance.execute(id, targets, calls);

        Governance.Parameters memory p = governance.parameters();
        assertEq(p.proposalThresholdBps, 200);
        assertEq(p.quorumBps, 2_000);
        assertEq(p.votingPeriod, 3 days);
        assertEq(p.timelockDelay, 30 days);
        assertEq(address(governance.token()), address(next));

        // Tokens locked in the old token are still Alice's to take back.
        vm.prank(alice);
        governance.unlock(_token(), SUPPLY / 10);
        assertEq(token.balanceOf(alice), SUPPLY * 20 / 100);
    }

    function test_parametersStayInBounds() public {
        Governance.Parameters[4] memory bad = [
            Governance.Parameters(0, 1_000, 7 days, 14 days),
            Governance.Parameters(100, 10_001, 7 days, 14 days),
            Governance.Parameters(100, 1_000, 1 days - 1, 14 days),
            Governance.Parameters(100, 1_000, 7 days, 2 days - 1)
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(address(governance));
            vm.expectRevert(Governance.InvalidParameters.selector);
            governance.setParameters(bad[i]);
        }
    }

    function testFuzz_unlockedBalanceAlwaysMatchesTheTokensHeld(uint96 a, uint96 b, uint96 out) public {
        _setToken();
        uint256 lockA = bound(a, 1, SUPPLY / 5);
        uint256 lockB = bound(b, 1, SUPPLY / 20);
        _lock(alice, lockA);
        _lock(bob, lockB);
        uint256 taken = bound(out, 0, lockA);
        if (taken != 0) {
            vm.prank(alice);
            governance.unlock(_token(), taken);
        }
        assertEq(
            token.balanceOf(address(governance)),
            governance.lockedBalance(_token(), alice) + governance.lockedBalance(_token(), bob)
        );
    }

    // ---------------------------------------------------------------- helpers

    function _token() internal view returns (IGovernanceToken) {
        return IGovernanceToken(address(token));
    }

    function _setToken() internal {
        vm.prank(deployer);
        governance.setToken(_token());
    }

    function _lock(address who, uint256 amount) internal {
        vm.startPrank(who);
        token.approve(address(governance), amount);
        governance.lock(amount);
        vm.stopPrank();
    }

    function _recordCall() internal view returns (address[] memory targets, bytes[] memory calls) {
        targets = new address[](1);
        calls = new bytes[](1);
        targets[0] = address(recorder);
        calls[0] = abi.encodeCall(CallRecorder.record, ());
    }

    function _proposeAsAlice() internal returns (uint256 id) {
        _setToken();
        _lock(alice, SUPPLY / 100);
        (address[] memory targets, bytes[] memory calls) = _recordCall();
        vm.prank(alice);
        id = governance.propose(targets, calls, "record a call");
    }
}
