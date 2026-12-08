// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {BackingLedger} from "../src/BackingLedger.sol";
import {SafeTransfer} from "../src/libraries/SafeTransfer.sol";
import {ExposedLedger} from "./mocks/LedgerHarnesses.sol";
import {FeeOnTransferToken, MockERC20, ReentrantToken, ShrinkableToken} from "./mocks/MockTokens.sol";

contract BackingLedgerTest is Test {
    ExposedLedger internal ledger;
    MockERC20 internal token;
    MockERC20 internal other;
    address internal user = makeAddr("user");

    function setUp() public {
        ledger = new ExposedLedger();
        token = new MockERC20();
        other = new MockERC20();
    }

    function _fund(MockERC20 t, uint256 amount) internal {
        t.mint(user, amount);
        vm.prank(user);
        t.approve(address(ledger), amount);
    }

    function _deposit(MockERC20 t, uint256 amount) internal {
        _fund(t, amount);
        ledger.deposit(address(t), user, amount);
    }

    function _backed(MockERC20 t) internal view returns (uint256) {
        return ledger.backed(ledger.HOME_CHAIN_ID(), address(t));
    }

    function _claims(MockERC20 t) internal view returns (uint256) {
        return ledger.claims(ledger.HOME_CHAIN_ID(), address(t));
    }

    function test_depositCreditsMeasuredAmount() public {
        _deposit(token, 100);
        assertEq(_backed(token), 100);
        assertEq(token.balanceOf(address(ledger)), 100);
    }

    function test_depositEmitsBackingChanged() public {
        _fund(token, 7);
        vm.expectEmit(address(ledger));
        emit BackingLedger.BackingChanged(ledger.HOME_CHAIN_ID(), address(token), 7, 0);
        ledger.deposit(address(token), user, 7);
    }

    function test_rejectsZeroAmounts() public {
        vm.expectRevert(BackingLedger.ZeroAmount.selector);
        ledger.deposit(address(token), user, 0);
        vm.expectRevert(BackingLedger.ZeroAmount.selector);
        ledger.outflow(address(token), user, 0);
    }

    function test_rejectsFeeOnTransferToken() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        fot.mint(user, 1000);
        vm.prank(user);
        fot.approve(address(ledger), 1000);
        vm.expectRevert(abi.encodeWithSelector(BackingLedger.BalanceChangeMismatch.selector, address(fot), 1000, 990));
        ledger.deposit(address(fot), user, 1000);
    }

    function test_rejectsAddressWithoutCode() public {
        address notAToken = makeAddr("notAToken");
        vm.expectRevert(abi.encodeWithSelector(SafeTransfer.TokenCallFailed.selector, notAToken));
        ledger.deposit(notAToken, user, 1);
    }

    function test_outflowCannotExceedBacked() public {
        _deposit(token, 100);
        // Tokens sent without a deposit are not backed and cannot be withdrawn through the ledger.
        token.mint(address(ledger), 1000);
        vm.expectRevert(abi.encodeWithSelector(BackingLedger.InsufficientUnclaimedBacking.selector, token, 101, 100));
        ledger.outflow(address(token), user, 101);
        ledger.outflow(address(token), user, 100);
        assertEq(_backed(token), 0);
    }

    function test_outflowCannotSpendReservedClaims() public {
        _deposit(token, 100);
        ledger.recordClaimable(address(token), 60);
        vm.expectRevert(abi.encodeWithSelector(BackingLedger.InsufficientUnclaimedBacking.selector, token, 41, 40));
        ledger.outflow(address(token), user, 41);
        ledger.outflow(address(token), user, 40);
        assertEq(_backed(token), 60);
        assertEq(_claims(token), 60);
    }

    function test_claimsCannotExceedBacked() public {
        _deposit(token, 100);
        vm.expectRevert(abi.encodeWithSelector(BackingLedger.ClaimsExceedBacked.selector, token, 101, 100));
        ledger.recordClaimable(address(token), 101);
    }

    function test_claimedCannotExceedClaims() public {
        _deposit(token, 100);
        ledger.recordClaimable(address(token), 10);
        vm.expectRevert(abi.encodeWithSelector(BackingLedger.ClaimExceedsClaims.selector, token, 11, 10));
        ledger.recordClaimed(address(token), 11);
        ledger.recordClaimed(address(token), 10);
        assertEq(_claims(token), 0);
        assertEq(_backed(token), 100, "claimed value stays backed as notes");
    }

    function test_executionReturnCreditsMeasuredOutput() public {
        uint256 before = ledger.balanceSnapshot(address(token));
        token.mint(address(ledger), 55);
        assertEq(ledger.executionReturn(address(token), before), 55);
        assertEq(_backed(token), 55);
    }

    function test_executionReturnRejectsBalanceDrop() public {
        ShrinkableToken s = new ShrinkableToken();
        s.mint(address(ledger), 10);
        uint256 before = ledger.balanceSnapshot(address(s));
        s.shrink(address(ledger), 1);
        vm.expectRevert(abi.encodeWithSelector(BackingLedger.BalanceDecreased.selector, s, 10, 9));
        ledger.executionReturn(address(s), before);
    }

    function test_balanceBelowBackedBlocksEveryChange() public {
        ShrinkableToken s = new ShrinkableToken();
        s.mint(user, 100);
        vm.prank(user);
        s.approve(address(ledger), 100);
        ledger.deposit(address(s), user, 100);
        s.shrink(address(ledger), 30);

        vm.expectRevert(abi.encodeWithSelector(BackingLedger.BalanceBelowBacked.selector, s, 50, 80));
        ledger.outflow(address(s), user, 20);
    }

    function test_reentrantCallIsRejected() public {
        ReentrantToken r = new ReentrantToken();
        r.mint(user, 100);
        vm.prank(user);
        r.approve(address(ledger), 100);
        r.arm(address(ledger), abi.encodeCall(ExposedLedger.outflow, (address(r), user, 1)));
        vm.expectRevert(BackingLedger.Reentrancy.selector);
        ledger.deposit(address(r), user, 100);
    }

    function test_assetsAreIsolated() public {
        _deposit(token, 100);
        _deposit(other, 5);
        vm.expectRevert(abi.encodeWithSelector(BackingLedger.InsufficientUnclaimedBacking.selector, other, 6, 5));
        ledger.outflow(address(other), user, 6);
        assertEq(_backed(token), 100);
    }

    function test_countersStayOnTheHomeChainAfterAChainIdChange() public {
        _deposit(token, 100);
        uint256 home = block.chainid;
        assertEq(ledger.HOME_CHAIN_ID(), home);
        vm.chainId(home + 1);
        assertEq(ledger.backed(home + 1, address(token)), 0);
        assertEq(ledger.unclaimedBacking(address(token)), 100);
        ledger.outflow(address(token), user, 40);
        assertEq(ledger.backed(home, address(token)), 60, "funds are not stranded by a chain id change");
    }

    function test_mutatorsRefuseToRunOutsideTheGuard() public {
        token.mint(user, 10);
        vm.prank(user);
        token.approve(address(ledger), 10);
        vm.expectRevert(BackingLedger.NotInGuardedCall.selector);
        ledger.unguardedDeposit(address(token), user, 10);
        assertEq(_backed(token), 0);
    }

    function testFuzz_depositThenOutflowRoundTrips(uint128 amount, uint128 out) public {
        vm.assume(amount > 0);
        out = uint128(bound(out, 1, amount));
        _deposit(token, amount);
        ledger.outflow(address(token), user, out);
        assertEq(_backed(token), uint256(amount) - out);
        assertGe(token.balanceOf(address(ledger)), _backed(token));
    }

    function testFuzz_outflowNeverExceedsUnclaimed(uint128 amount, uint128 reserved, uint256 out) public {
        vm.assume(amount > 0);
        reserved = uint128(bound(reserved, 0, amount));
        _deposit(token, amount);
        ledger.recordClaimable(address(token), reserved);
        uint256 available = uint256(amount) - reserved;
        out = bound(out, available + 1, type(uint256).max);
        vm.expectRevert(
            abi.encodeWithSelector(BackingLedger.InsufficientUnclaimedBacking.selector, token, out, available)
        );
        ledger.outflow(address(token), user, out);
    }
}
