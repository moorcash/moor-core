// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MoorRouter} from "../src/MoorRouter.sol";
import {FeeOnTransferToken, MockERC20} from "./mocks/MockTokens.sol";
import {
    DoubleEntryToken,
    MockAggregator,
    NATIVE,
    ReentrantAggregator,
    ThiefAggregator,
    UsdtLikeToken
} from "./mocks/RouterMocks.sol";

contract MoorRouterTest is Test {
    address internal constant FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;
    uint256 internal constant FEE_BPS = 5;

    MoorRouter internal router;
    MockAggregator internal aggregator;
    ReentrantAggregator internal reentrant;
    ThiefAggregator internal thief;
    MockAggregator internal unlisted;
    MockERC20 internal tokenA;
    MockERC20 internal tokenB;
    address internal user = makeAddr("user");

    function setUp() public {
        aggregator = new MockAggregator();
        reentrant = new ReentrantAggregator();
        thief = new ThiefAggregator();
        unlisted = new MockAggregator();
        tokenA = new MockERC20();
        tokenB = new MockERC20();

        address[] memory targets = new address[](3);
        targets[0] = address(aggregator);
        targets[1] = address(reentrant);
        targets[2] = address(thief);
        router = new MoorRouter(FEE_RECIPIENT, FEE_BPS, targets);

        tokenB.mint(address(aggregator), type(uint128).max);
        vm.deal(address(aggregator), type(uint128).max);
    }

    // ---------------------------------------------------------------- helpers

    function _fund(address token, uint256 amount) internal {
        MockERC20(token).mint(user, amount);
        vm.prank(user);
        MockERC20(token).approve(address(router), amount);
    }

    function _fee(uint256 amount) internal pure returns (uint256) {
        return amount * FEE_BPS / 10_000;
    }

    function _swapData(address tokenIn, uint256 pull, address tokenOut, uint256 out, uint256 nativeRefund)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodeCall(MockAggregator.swap, (tokenIn, pull, tokenOut, out, address(router), nativeRefund));
    }

    function _swap(
        address tokenIn,
        uint256 amountIn,
        address tokenOut,
        uint256 minOut,
        address target,
        bytes memory data
    ) internal returns (uint256) {
        vm.prank(user);
        return router.swap(tokenIn, amountIn, tokenOut, minOut, target, data);
    }

    function _assertRouterEmpty(address token) internal view {
        if (token == NATIVE) assertEq(address(router).balance, 0, "router kept native coin");
        else assertEq(MockERC20(token).balanceOf(address(router)), 0, "router kept tokens");
    }

    function _assertNoAllowance(address token, address target) internal view {
        assertEq(MockERC20(token).allowance(address(router), target), 0, "router left an allowance");
    }

    // ---------------------------------------------------------------- happy paths

    function test_erc20ToErc20() public {
        uint256 amountIn = 1_000_000;
        uint256 forwarded = amountIn - _fee(amountIn);
        _fund(address(tokenA), amountIn);

        uint256 out = _swap(
            address(tokenA),
            amountIn,
            address(tokenB),
            900,
            address(aggregator),
            _swapData(address(tokenA), forwarded, address(tokenB), 990, 0)
        );

        assertEq(out, 990);
        assertEq(tokenB.balanceOf(user), 990);
        assertEq(tokenA.balanceOf(user), 0);
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), 500);
        assertEq(tokenA.balanceOf(address(aggregator)), forwarded);
        _assertRouterEmpty(address(tokenA));
        _assertRouterEmpty(address(tokenB));
        _assertNoAllowance(address(tokenA), address(aggregator));
    }

    function test_nativeToErc20() public {
        uint256 amountIn = 2 ether;
        uint256 forwarded = amountIn - _fee(amountIn);
        vm.deal(user, amountIn);

        vm.prank(user);
        uint256 out = router.swap{value: amountIn}(
            NATIVE, amountIn, address(tokenB), 1, address(aggregator), _swapData(NATIVE, 0, address(tokenB), 3000e6, 0)
        );

        assertEq(out, 3000e6);
        assertEq(tokenB.balanceOf(user), 3000e6);
        assertEq(user.balance, 0);
        assertEq(FEE_RECIPIENT.balance, _fee(amountIn));
        assertEq(address(aggregator).balance, uint256(type(uint128).max) + forwarded);
        _assertRouterEmpty(NATIVE);
        _assertRouterEmpty(address(tokenB));
    }

    function test_erc20ToNative() public {
        uint256 amountIn = 3000e6;
        uint256 forwarded = amountIn - _fee(amountIn);
        _fund(address(tokenA), amountIn);

        uint256 out = _swap(
            address(tokenA),
            amountIn,
            NATIVE,
            1 ether,
            address(aggregator),
            _swapData(address(tokenA), forwarded, NATIVE, 1.5 ether, 0)
        );

        assertEq(out, 1.5 ether);
        assertEq(user.balance, 1.5 ether);
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), _fee(amountIn));
        _assertRouterEmpty(address(tokenA));
        _assertRouterEmpty(NATIVE);
        _assertNoAllowance(address(tokenA), address(aggregator));
    }

    function test_emitsSwapped() public {
        uint256 amountIn = 10_000;
        _fund(address(tokenA), amountIn);
        bytes memory data = _swapData(address(tokenA), 9995, address(tokenB), 77, 0);

        vm.expectEmit(address(router));
        emit MoorRouter.Swapped(user, address(tokenA), amountIn, address(tokenB), 77, address(aggregator), 5);
        _swap(address(tokenA), amountIn, address(tokenB), 77, address(aggregator), data);
    }

    // ---------------------------------------------------------------- fee math

    function test_feeIsFiveBasisPointsToFixedRecipient() public view {
        assertEq(router.feeBps(), 5);
        assertEq(router.feeRecipient(), FEE_RECIPIENT);
        assertEq(router.MAX_FEE_BPS(), 10);
    }

    function test_feeMathExact() public {
        uint256 amountIn = 123_456_789;
        uint256 fee = 61_728; // floor(123_456_789 * 5 / 10_000)
        _fund(address(tokenA), amountIn);
        _swap(
            address(tokenA),
            amountIn,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(address(tokenA), amountIn - fee, address(tokenB), 1, 0)
        );
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), fee);
        assertEq(tokenA.balanceOf(address(aggregator)), amountIn - fee);
    }

    function test_feeRoundsDownOnDust() public {
        _fund(address(tokenA), 1999);
        _swap(
            address(tokenA),
            1999,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(address(tokenA), 1999, address(tokenB), 1, 0)
        );
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), 0);
        assertEq(tokenA.balanceOf(address(aggregator)), 1999);
    }

    function test_zeroFeeRouterSendsNothingToRecipient() public {
        address[] memory targets = new address[](1);
        targets[0] = address(aggregator);
        router = new MoorRouter(FEE_RECIPIENT, 0, targets);
        _fund(address(tokenA), 1e18);
        _swap(
            address(tokenA),
            1e18,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(address(tokenA), 1e18, address(tokenB), 1, 0)
        );
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), 0);
    }

    // ---------------------------------------------------------------- slippage and output

    function test_revertsBelowMinOut() public {
        _fund(address(tokenA), 10_000);
        bytes memory data = _swapData(address(tokenA), 9995, address(tokenB), 99, 0);
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.InsufficientOutput.selector, 99, 100));
        _swap(address(tokenA), 10_000, address(tokenB), 100, address(aggregator), data);
    }

    function test_revertsWhenOutputGoesElsewhere() public {
        _fund(address(tokenA), 10_000);
        bytes memory data = abi.encodeCall(MockAggregator.swap, (address(tokenA), 9995, address(tokenB), 100, user, 0));
        vm.expectRevert(MoorRouter.NoOutput.selector);
        _swap(address(tokenA), 10_000, address(tokenB), 0, address(aggregator), data);
    }

    function test_bubblesTargetRevertReason() public {
        _fund(address(tokenA), 10_000);
        vm.expectRevert(bytes("MockAggregator: no route"));
        _swap(address(tokenA), 10_000, address(tokenB), 1, address(aggregator), abi.encodeCall(MockAggregator.fail, ()));

        vm.expectRevert(MoorRouter.SwapCallFailed.selector);
        _swap(
            address(tokenA),
            10_000,
            address(tokenB),
            1,
            address(aggregator),
            abi.encodeCall(MockAggregator.failSilently, ())
        );
    }

    // ---------------------------------------------------------------- input checks

    function test_rejectsNonAllowlistedTarget() public {
        _fund(address(tokenA), 10_000);
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.TargetNotAllowed.selector, address(unlisted)));
        _swap(address(tokenA), 10_000, address(tokenB), 1, address(unlisted), "");

        vm.expectRevert(abi.encodeWithSelector(MoorRouter.TargetNotAllowed.selector, address(router)));
        _swap(address(tokenA), 10_000, address(tokenB), 1, address(router), "");
    }

    function test_rejectsTokenAsTarget() public {
        // Even a token wrongly put on the target list cannot be called as the input or output of a swap.
        address[] memory targets = new address[](2);
        targets[0] = address(aggregator);
        targets[1] = address(tokenA);
        router = new MoorRouter(FEE_RECIPIENT, FEE_BPS, targets);
        _fund(address(tokenA), 10_000);
        bytes memory steal = abi.encodeCall(MockERC20.transfer, (user, 1));

        vm.expectRevert(abi.encodeWithSelector(MoorRouter.TargetNotAllowed.selector, address(tokenA)));
        _swap(address(tokenA), 10_000, address(tokenB), 1, address(tokenA), steal);
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.TargetNotAllowed.selector, address(tokenA)));
        _swap(address(tokenB), 10_000, address(tokenA), 1, address(tokenA), steal);
    }

    function test_rejectsSameTokenZeroAmountAndZeroAddress() public {
        vm.expectRevert(MoorRouter.SameToken.selector);
        _swap(address(tokenA), 1, address(tokenA), 1, address(aggregator), "");
        vm.expectRevert(MoorRouter.ZeroAmount.selector);
        _swap(address(tokenA), 0, address(tokenB), 1, address(aggregator), "");
        vm.expectRevert(MoorRouter.ZeroAddress.selector);
        _swap(address(0), 1, address(tokenB), 1, address(aggregator), "");
        vm.expectRevert(MoorRouter.ZeroAddress.selector);
        _swap(address(tokenA), 1, address(0), 1, address(aggregator), "");
    }

    function test_rejectsNativeValueMismatch() public {
        vm.deal(user, 2 ether);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.NativeValueMismatch.selector, 1 ether, 0.5 ether));
        router.swap{value: 0.5 ether}(NATIVE, 1 ether, address(tokenB), 1, address(aggregator), "");

        _fund(address(tokenA), 10_000);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.NativeValueMismatch.selector, 0, 1));
        router.swap{value: 1}(address(tokenA), 10_000, address(tokenB), 1, address(aggregator), "");
    }

    function test_refusesNativeOutsideASwap() public {
        vm.deal(user, 1 ether);
        vm.prank(user);
        (bool ok, bytes memory ret) = address(router).call{value: 1 ether}("");
        assertFalse(ok);
        assertEq(ret, abi.encodeWithSelector(MoorRouter.UnexpectedNative.selector));
        _assertRouterEmpty(NATIVE);
    }

    // ---------------------------------------------------------------- malicious targets

    function test_targetCannotPullMoreThanApproved() public {
        _fund(address(tokenA), 10_000);
        // Router already holds stray tokens; the target still cannot take them.
        tokenA.mint(address(router), 5000);
        bytes memory data = abi.encodeCall(ThiefAggregator.pullMore, (address(tokenA), 9996));
        vm.expectRevert(); // allowance underflow inside the token
        _swap(address(tokenA), 10_000, address(tokenB), 0, address(thief), data);
    }

    function test_targetCannotReenter() public {
        _fund(address(tokenA), 10_000);
        bytes memory data =
            abi.encodeCall(ReentrantAggregator.attack, (router, address(tokenA), 10_000, address(tokenB)));
        vm.expectRevert(MoorRouter.Reentrancy.selector);
        _swap(address(tokenA), 10_000, address(tokenB), 0, address(reentrant), data);
    }

    function test_targetCannotSpendOtherUsersApprovals() public {
        address victim = makeAddr("victim");
        tokenA.mint(victim, 1e18);
        vm.prank(victim);
        tokenA.approve(address(router), type(uint256).max);

        _fund(address(tokenA), 10_000);
        bytes memory data = abi.encodeCall(ThiefAggregator.stealFrom, (address(tokenA), victim, 1e18));
        vm.expectRevert(); // the victim approved the router, not the target
        _swap(address(tokenA), 10_000, address(tokenB), 0, address(thief), data);
        assertEq(tokenA.balanceOf(victim), 1e18);
    }

    function test_partialPullRefundsInputAndClearsAllowance() public {
        uint256 amountIn = 10_000;
        uint256 forwarded = amountIn - _fee(amountIn);
        _fund(address(tokenA), amountIn);

        _swap(
            address(tokenA),
            amountIn,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(address(tokenA), 4000, address(tokenB), 40, 0)
        );

        assertEq(tokenA.balanceOf(user), forwarded - 4000);
        assertEq(tokenB.balanceOf(user), 40);
        _assertNoAllowance(address(tokenA), address(aggregator));
        _assertRouterEmpty(address(tokenA));
        _assertRouterEmpty(address(tokenB));
    }

    function test_unpulledInputIsRefundedInFull() public {
        uint256 amountIn = 10_000;
        _fund(address(tokenA), amountIn);
        _swap(
            address(tokenA),
            amountIn,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(address(tokenA), 0, address(tokenB), 1, 0)
        );
        assertEq(tokenA.balanceOf(user), amountIn - _fee(amountIn));
        _assertNoAllowance(address(tokenA), address(aggregator));
        _assertRouterEmpty(address(tokenA));
    }

    function test_unusedNativeInputIsRefunded() public {
        uint256 amountIn = 1 ether;
        vm.deal(user, amountIn);
        vm.prank(user);
        router.swap{value: amountIn}(
            NATIVE,
            amountIn,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(NATIVE, 0, address(tokenB), 5, 0.3 ether)
        );
        assertEq(user.balance, 0.3 ether);
        assertEq(tokenB.balanceOf(user), 5);
        _assertRouterEmpty(NATIVE);
    }

    function test_preexistingBalancesAreNotPaidOut() public {
        // Stray tokens sent to the router by someone else are not counted as output or refund.
        tokenA.mint(address(router), 111);
        tokenB.mint(address(router), 222);
        _fund(address(tokenA), 10_000);
        uint256 out = _swap(
            address(tokenA),
            10_000,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(address(tokenA), 9995, address(tokenB), 50, 0)
        );
        assertEq(out, 50);
        assertEq(tokenB.balanceOf(user), 50);
        assertEq(tokenA.balanceOf(address(router)), 111);
        assertEq(tokenB.balanceOf(address(router)), 222);
    }

    // ---------------------------------------------------------------- non-standard tokens

    function test_usdtLikeTokenInAndOut() public {
        UsdtLikeToken usdt = new UsdtLikeToken();
        uint256 amountIn = 1_000_000;
        uint256 forwarded = amountIn - _fee(amountIn);
        usdt.mint(user, amountIn);
        vm.prank(user);
        usdt.approve(address(router), amountIn);

        // Partial pull leaves a non-zero allowance the router must clear.
        _swap(
            address(usdt),
            amountIn,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(address(usdt), forwarded - 10, address(tokenB), 7, 0)
        );
        assertEq(usdt.allowance(address(router), address(aggregator)), 0);
        assertEq(usdt.balanceOf(user), 10);
        assertEq(usdt.balanceOf(FEE_RECIPIENT), _fee(amountIn));
        assertEq(usdt.balanceOf(address(router)), 0);

        // A second swap with the same token approves again from zero.
        usdt.mint(user, amountIn);
        vm.prank(user);
        usdt.approve(address(router), 0);
        vm.prank(user);
        usdt.approve(address(router), amountIn);
        _swap(
            address(usdt),
            amountIn,
            address(tokenB),
            1,
            address(aggregator),
            _swapData(address(usdt), forwarded, address(tokenB), 7, 0)
        );

        // And as output.
        usdt.mint(address(aggregator), 500);
        _fund(address(tokenA), 10_000);
        uint256 out = _swap(
            address(tokenA),
            10_000,
            address(usdt),
            500,
            address(aggregator),
            _swapData(address(tokenA), 9995, address(usdt), 500, 0)
        );
        assertEq(out, 500);
        assertEq(usdt.balanceOf(address(router)), 0);
    }

    function test_feeOnTransferInputPaysFeeOnReceivedAmount() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        uint256 amountIn = 1_000_000;
        uint256 received = amountIn - amountIn / 100;
        uint256 fee = _fee(received);
        fot.mint(user, amountIn);
        vm.prank(user);
        fot.approve(address(router), amountIn);

        vm.expectEmit(address(router));
        emit MoorRouter.Swapped(user, address(fot), received, address(tokenB), 9, address(aggregator), fee);
        _swap(
            address(fot),
            amountIn,
            address(tokenB),
            9,
            address(aggregator),
            _swapData(address(fot), received - fee, address(tokenB), 9, 0)
        );

        assertEq(fot.balanceOf(FEE_RECIPIENT), fee - fee / 100);
        assertEq(fot.balanceOf(address(router)), 0);
        _assertNoAllowance(address(fot), address(aggregator));
    }

    // ---------------------------------------------------------------- construction and powers

    function test_constructorRejectsBadArguments() public {
        address[] memory targets = new address[](1);
        targets[0] = address(aggregator);

        vm.expectRevert(MoorRouter.ZeroAddress.selector);
        new MoorRouter(address(0), FEE_BPS, targets);
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.FeeTooHigh.selector, 11));
        new MoorRouter(FEE_RECIPIENT, 11, targets);
        vm.expectRevert(MoorRouter.NoTargets.selector);
        new MoorRouter(FEE_RECIPIENT, FEE_BPS, new address[](0));

        address[] memory bad = new address[](1);
        bad[0] = makeAddr("eoa");
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.InvalidTarget.selector, bad[0]));
        new MoorRouter(FEE_RECIPIENT, FEE_BPS, bad);
        bad[0] = NATIVE;
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.InvalidTarget.selector, NATIVE));
        new MoorRouter(FEE_RECIPIENT, FEE_BPS, bad);

        address[] memory dup = new address[](2);
        dup[0] = address(aggregator);
        dup[1] = address(aggregator);
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.DuplicateTarget.selector, address(aggregator)));
        new MoorRouter(FEE_RECIPIENT, FEE_BPS, dup);
    }

    function test_targetListIsFixed() public view {
        address[] memory targets = router.allowedTargets();
        assertEq(targets.length, 3);
        assertEq(targets[0], address(aggregator));
        assertTrue(router.isAllowedTarget(address(thief)));
        assertFalse(router.isAllowedTarget(address(unlisted)));
    }

    function test_hasNoPrivilegedFunctions() public {
        string[10] memory probes = [
            "owner()",
            "transferOwnership(address)",
            "pause()",
            "unpause()",
            "setFee(uint256)",
            "setFeeRecipient(address)",
            "addTarget(address)",
            "removeTarget(address)",
            "upgradeTo(address)",
            "rescue(address,address,uint256)"
        ];
        for (uint256 i; i < probes.length; ++i) {
            (bool ok,) = address(router).call(abi.encodeWithSignature(probes[i]));
            assertFalse(ok, probes[i]);
        }
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_erc20Swap(uint256 amountIn, uint256 pull, uint256 out) public {
        amountIn = bound(amountIn, 1, type(uint96).max);
        uint256 fee = _fee(amountIn);
        uint256 forwarded = amountIn - fee;
        pull = bound(pull, 0, forwarded);
        out = bound(out, 1, type(uint96).max);
        _fund(address(tokenA), amountIn);

        uint256 got = _swap(
            address(tokenA),
            amountIn,
            address(tokenB),
            out,
            address(aggregator),
            _swapData(address(tokenA), pull, address(tokenB), out, 0)
        );

        assertEq(got, out);
        assertEq(tokenB.balanceOf(user), out);
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), fee);
        assertEq(tokenA.balanceOf(user), forwarded - pull);
        assertEq(
            tokenA.balanceOf(user) + tokenA.balanceOf(FEE_RECIPIENT) + tokenA.balanceOf(address(aggregator)), amountIn
        );
        _assertRouterEmpty(address(tokenA));
        _assertRouterEmpty(address(tokenB));
        _assertNoAllowance(address(tokenA), address(aggregator));
    }

    function testFuzz_nativeSwaps(uint256 amountIn, uint256 refund, uint256 out) public {
        amountIn = bound(amountIn, 1, type(uint96).max);
        uint256 fee = _fee(amountIn);
        refund = bound(refund, 0, amountIn - fee);
        out = bound(out, 1, type(uint96).max);
        vm.deal(user, amountIn);

        vm.prank(user);
        router.swap{value: amountIn}(
            NATIVE,
            amountIn,
            address(tokenB),
            out,
            address(aggregator),
            _swapData(NATIVE, 0, address(tokenB), out, refund)
        );
        assertEq(user.balance, refund);
        assertEq(FEE_RECIPIENT.balance, fee);
        assertEq(tokenB.balanceOf(user), out);
        _assertRouterEmpty(NATIVE);

        _fund(address(tokenA), amountIn);
        _swap(
            address(tokenA),
            amountIn,
            NATIVE,
            out,
            address(aggregator),
            _swapData(address(tokenA), amountIn - fee, NATIVE, out, 0)
        );
        assertEq(user.balance, refund + out);
        _assertRouterEmpty(address(tokenA));
        _assertRouterEmpty(NATIVE);
    }

    function testFuzz_minOutIsEnforced(uint256 out, uint256 minOut) public {
        out = bound(out, 1, type(uint96).max);
        minOut = bound(minOut, out + 1, type(uint256).max);
        _fund(address(tokenA), 10_000);
        bytes memory data = _swapData(address(tokenA), 9995, address(tokenB), out, 0);
        vm.expectRevert(abi.encodeWithSelector(MoorRouter.InsufficientOutput.selector, out, minOut));
        _swap(address(tokenA), 10_000, address(tokenB), minOut, address(aggregator), data);
    }

    // ---------------------------------------------------------------- review regressions

    function test_doubleEntryTokenCannotPayOutStrayBalance() public {
        // Input through one entry point and "output" through the other share a ledger. A no-op target must not
        // turn the input that just arrived into output and drain tokens already sitting in the router.
        DoubleEntryToken token = new DoubleEntryToken();
        address second = token.secondEntry();
        token.mint(address(router), 50_000);
        token.mint(user, 10_000);
        vm.prank(user);
        token.approve(address(router), 10_000);

        bytes memory noop = _swapData(address(tokenA), 0, address(tokenB), 0, 0);
        vm.expectRevert(MoorRouter.NoOutput.selector);
        _swap(second, 10_000, address(token), 1, address(aggregator), noop);
        assertEq(token.balanceOf(address(router)), 50_000);
    }

    function test_rejectsNativeSentDuringAnErc20OnlySwap() public {
        // Native coin arriving in a swap that involves no native leg would be stuck in the router for good.
        _fund(address(tokenA), 10_000);
        bytes memory data = _swapData(address(tokenA), 9995, address(tokenB), 50, 1 ether);
        // The mock aggregator reports the refused native send with its own reason.
        vm.expectRevert("native send failed");
        _swap(address(tokenA), 10_000, address(tokenB), 1, address(aggregator), data);
        _assertRouterEmpty(NATIVE);
    }
}
