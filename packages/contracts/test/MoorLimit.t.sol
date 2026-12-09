// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MoorLimit} from "../src/MoorLimit.sol";
import {FeeOnTransferToken, MockERC20} from "./mocks/MockTokens.sol";
import {NATIVE, UsdtLikeToken} from "./mocks/SwapMocks.sol";
import {MockVenue, ReentrantKeeper, ReentrantVenue, SkimmingVenue, ThiefVenue} from "./mocks/LimitMocks.sol";

contract MoorLimitTest is Test {
    address internal constant FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;
    uint256 internal constant FEE_BPS = 5;

    MoorLimit internal limit;
    MockVenue internal venue;
    ReentrantVenue internal reentrant;
    ThiefVenue internal thief;
    MockVenue internal unlisted;
    MockERC20 internal tokenA;
    MockERC20 internal tokenB;
    address internal maker = makeAddr("maker");
    address internal keeper = makeAddr("keeper");
    uint256 internal nextNonce;

    function setUp() public {
        venue = new MockVenue();
        reentrant = new ReentrantVenue();
        thief = new ThiefVenue();
        unlisted = new MockVenue();
        tokenA = new MockERC20();
        tokenB = new MockERC20();

        address[] memory targets = new address[](3);
        targets[0] = address(venue);
        targets[1] = address(reentrant);
        targets[2] = address(thief);
        limit = new MoorLimit(FEE_RECIPIENT, FEE_BPS, targets);

        tokenB.mint(address(venue), type(uint128).max);
        vm.deal(address(venue), type(uint128).max);
    }

    // ---------------------------------------------------------------- helpers

    function _order(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, uint256 maxKeeperFee)
        internal
        returns (MoorLimit.Order memory)
    {
        return MoorLimit.Order({
            maker: maker,
            tokenIn: tokenIn,
            tokenOut: tokenOut,
            amountIn: amountIn,
            minAmountOut: minOut,
            maxKeeperFee: maxKeeperFee,
            expiry: block.timestamp + 1 days,
            nonce: nextNonce++
        });
    }

    function _place(MoorLimit.Order memory order) internal returns (bytes32 orderHash) {
        MockERC20(order.tokenIn).mint(maker, order.amountIn);
        vm.startPrank(maker);
        MockERC20(order.tokenIn).approve(address(limit), order.amountIn);
        orderHash = limit.place(order);
        vm.stopPrank();
    }

    function _fee(uint256 amount) internal pure returns (uint256) {
        return amount * FEE_BPS / 10_000;
    }

    function _forwarded(uint256 amount) internal pure returns (uint256) {
        return amount - _fee(amount);
    }

    function _swapData(MoorLimit.Order memory order, uint256 pull, uint256 out) internal view returns (bytes memory) {
        return abi.encodeCall(MockVenue.swap, (order.tokenIn, pull, order.tokenOut, out, address(limit)));
    }

    function _fill(MoorLimit.Order memory order, address target, bytes memory data, uint256 keeperFee)
        internal
        returns (uint256)
    {
        vm.prank(keeper);
        return limit.fill(order, target, data, keeperFee);
    }

    function _balanceOf(address token, address account) internal view returns (uint256) {
        if (token == NATIVE) return account.balance;
        return MockERC20(token).balanceOf(account);
    }

    /// @dev MoorLimit must hold nothing and owe no allowance to any venue once a call ends.
    function _assertClean(address token) internal view {
        assertEq(address(limit).balance, 0, "limit kept native coin");
        if (token == NATIVE) return;
        assertEq(MockERC20(token).balanceOf(address(limit)), 0, "limit kept tokens");
        assertEq(MockERC20(token).allowance(address(limit), address(venue)), 0, "allowance left to venue");
        assertEq(MockERC20(token).allowance(address(limit), address(reentrant)), 0, "allowance left to reentrant");
        assertEq(MockERC20(token).allowance(address(limit), address(thief)), 0, "allowance left to thief");
    }

    function _assertClean(address a, address b) internal view {
        _assertClean(a);
        _assertClean(b);
    }

    // ---------------------------------------------------------------- place and cancel

    function test_placeStoresLiveOrderAndLeavesFundsWithMaker() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 2000e18, 5e18);
        tokenA.mint(maker, 1e18);
        bytes32 expected = limit.hashOrder(order);

        vm.expectEmit(address(limit));
        emit MoorLimit.OrderPlaced(
            expected, maker, address(tokenA), address(tokenB), 1e18, 2000e18, 5e18, order.expiry, order.nonce
        );
        vm.prank(maker);
        bytes32 orderHash = limit.place(order);

        assertEq(orderHash, expected);
        assertEq(uint8(limit.orderStatus(orderHash)), uint8(MoorLimit.Status.Live));
        assertEq(tokenA.balanceOf(maker), 1e18);
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_hashIsEip712() public view {
        MoorLimit.Order memory order = MoorLimit.Order(maker, address(tokenA), NATIVE, 7, 8, 9, 10, 11);
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("MoorLimit"),
                keccak256("1"),
                block.chainid,
                address(limit)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Order(address maker,address tokenIn,address tokenOut,uint256 amountIn,uint256 minAmountOut,uint256 maxKeeperFee,uint256 expiry,uint256 nonce)"
                ),
                order.maker,
                order.tokenIn,
                order.tokenOut,
                order.amountIn,
                order.minAmountOut,
                order.maxKeeperFee,
                order.expiry,
                order.nonce
            )
        );
        assertEq(limit.domainSeparator(), domain);
        assertEq(limit.hashOrder(order), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function test_onlyMakerCanPlaceOrCancel() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 0);
        vm.prank(keeper);
        vm.expectRevert(MoorLimit.NotMaker.selector);
        limit.place(order);

        _place(order);
        vm.prank(keeper);
        vm.expectRevert(MoorLimit.NotMaker.selector);
        limit.cancel(order);
    }

    function test_rejectsInvalidOrders() public {
        MoorLimit.Order[] memory bad = new MoorLimit.Order[](7);
        bad[0] = _order(NATIVE, address(tokenB), 1, 1, 0);
        bad[1] = _order(address(0), address(tokenB), 1, 1, 0);
        bad[2] = _order(address(tokenA), address(0), 1, 1, 0);
        bad[3] = _order(address(tokenA), address(tokenA), 1, 1, 0);
        bad[4] = _order(address(tokenA), address(tokenB), 0, 1, 0);
        bad[5] = _order(address(tokenA), address(tokenB), 1, 0, 0);
        bad[6] = _order(address(tokenA), address(tokenB), 1, 1, 0);
        bad[6].expiry = block.timestamp;
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(maker);
            vm.expectRevert(MoorLimit.InvalidOrder.selector);
            limit.place(bad[i]);
        }
    }

    function test_cannotPlaceTheSameOrderTwice() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 0);
        bytes32 orderHash = _place(order);
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.OrderExists.selector, orderHash));
        limit.place(order);
    }

    function test_cancelledOrderCannotFillOrBePlacedAgain() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 0);
        bytes32 orderHash = _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 2e18);

        vm.expectEmit(address(limit));
        emit MoorLimit.OrderCancelled(orderHash, maker);
        vm.prank(maker);
        limit.cancel(order);
        assertEq(uint8(limit.orderStatus(orderHash)), uint8(MoorLimit.Status.Cancelled));

        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.OrderNotLive.selector, orderHash, MoorLimit.Status.Cancelled));
        limit.fill(order, address(venue), data, 0);

        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.OrderNotLive.selector, orderHash, MoorLimit.Status.Cancelled));
        limit.cancel(order);

        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.OrderExists.selector, orderHash));
        limit.place(order);
        assertEq(tokenA.balanceOf(maker), 1e18);
        _assertClean(address(tokenA), address(tokenB));
    }

    // ---------------------------------------------------------------- fill happy paths

    function test_fillErc20ToErc20() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1990e18, 5e18);
        bytes32 orderHash = _place(order);
        uint256 out = 2000e18;
        uint256 keeperFee = 3e18;

        uint256 makerAmount = _fill(order, address(venue), _swapData(order, _forwarded(1e18), out), keeperFee);

        assertEq(makerAmount, out - keeperFee);
        assertEq(tokenB.balanceOf(maker), out - keeperFee);
        assertEq(tokenB.balanceOf(keeper), keeperFee);
        assertEq(tokenA.balanceOf(maker), 0);
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), _fee(1e18));
        assertEq(tokenA.balanceOf(address(venue)), _forwarded(1e18));
        assertEq(uint8(limit.orderStatus(orderHash)), uint8(MoorLimit.Status.Filled));
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_fillErc20ToNative() public {
        MoorLimit.Order memory order = _order(address(tokenA), NATIVE, 3000e18, 0.99 ether, 0.005 ether);
        _place(order);
        uint256 out = 1 ether;
        uint256 keeperFee = 0.004 ether;

        _fill(order, address(venue), _swapData(order, _forwarded(3000e18), out), keeperFee);

        assertEq(maker.balance, out - keeperFee);
        assertEq(keeper.balance, keeperFee);
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), _fee(3000e18));
        _assertClean(address(tokenA), NATIVE);
    }

    function test_emitsOrderFilled() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 1e17);
        bytes32 orderHash = _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 2e18);

        vm.expectEmit(address(limit));
        emit MoorLimit.OrderFilled(orderHash, maker, keeper, address(venue), 1e18, _fee(1e18), 2e18, 1e17, 2e18 - 1e17);
        _fill(order, address(venue), data, 1e17);
    }

    function test_fillAtExactExpiryStillWorks() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 0);
        _place(order);
        vm.warp(order.expiry);
        _fill(order, address(venue), _swapData(order, _forwarded(1e18), 1e18), 0);
        assertEq(tokenB.balanceOf(maker), 1e18);
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_zeroFeeDeploymentSendsNothingToRecipient() public {
        address[] memory targets = new address[](1);
        targets[0] = address(venue);
        limit = new MoorLimit(FEE_RECIPIENT, 0, targets);
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 0);
        _place(order);
        _fill(order, address(venue), _swapData(order, 1e18, 1e18), 0);
        assertEq(tokenA.balanceOf(FEE_RECIPIENT), 0);
        _assertClean(address(tokenA), address(tokenB));
    }

    // ---------------------------------------------------------------- fill rejections

    function test_unplacedOrderCannotFillEvenWithAnAllowance() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 0);
        tokenA.mint(maker, 1e18);
        vm.prank(maker);
        tokenA.approve(address(limit), 1e18);
        bytes32 orderHash = limit.hashOrder(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 2e18);

        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.OrderNotLive.selector, orderHash, MoorLimit.Status.None));
        limit.fill(order, address(venue), data, 0);

        // A changed field is a different order: a keeper cannot fill a placed order on other terms.
        _place(order);
        order.minAmountOut = 1;
        orderHash = limit.hashOrder(order);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.OrderNotLive.selector, orderHash, MoorLimit.Status.None));
        limit.fill(order, address(venue), data, 0);
    }

    function test_expiredOrderCannotFill() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 0);
        bytes32 orderHash = _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 2e18);
        vm.warp(order.expiry + 1);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.OrderExpired.selector, orderHash));
        limit.fill(order, address(venue), data, 0);
    }

    function test_cannotFillTwice() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 0);
        bytes32 orderHash = _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 2e18);
        _fill(order, address(venue), data, 0);

        // Even with a fresh allowance and balance, the same order never pays out twice.
        tokenA.mint(maker, 1e18);
        vm.prank(maker);
        tokenA.approve(address(limit), 1e18);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.OrderNotLive.selector, orderHash, MoorLimit.Status.Filled));
        limit.fill(order, address(venue), data, 0);
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_keeperFeeAboveCapReverts() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1e18, 5);
        _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 2e18);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.KeeperFeeTooHigh.selector, 6, 5));
        limit.fill(order, address(venue), data, 6);
    }

    function test_outputBelowMinimumAfterKeeperFeeReverts() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1000, 100);
        _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 1099);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.InsufficientOutput.selector, 999, 1000));
        limit.fill(order, address(venue), data, 100);

        // The same output with a smaller keeper fee clears the minimum.
        _fill(order, address(venue), data, 99);
        assertEq(tokenB.balanceOf(maker), 1000);
        assertEq(tokenB.balanceOf(keeper), 99);
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_outputAtOrBelowKeeperFeeReverts() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 100);
        _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 100);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.InsufficientOutput.selector, 0, 1));
        limit.fill(order, address(venue), data, 100);
    }

    function test_outputSentElsewhereReverts() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        _place(order);
        bytes memory data =
            abi.encodeCall(MockVenue.swap, (address(tokenA), _forwarded(1e18), address(tokenB), 2e18, keeper));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.InsufficientOutput.selector, 0, 1));
        limit.fill(order, address(venue), data, 0);
    }

    function test_rejectsNonAllowlistedAndTokenTargets() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 2e18);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.TargetNotAllowed.selector, address(unlisted)));
        limit.fill(order, address(unlisted), data, 0);

        bytes memory steal = abi.encodeCall(MockERC20.transferFrom, (maker, keeper, 1e18));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.TargetNotAllowed.selector, address(tokenA)));
        limit.fill(order, address(tokenA), steal, 0);
    }

    function test_bubblesVenueRevertReason() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        _place(order);
        vm.prank(keeper);
        vm.expectRevert(bytes("MockVenue: no route"));
        limit.fill(order, address(venue), abi.encodeCall(MockVenue.fail, ()), 0);

        vm.prank(keeper);
        vm.expectRevert(MoorLimit.SwapCallFailed.selector);
        limit.fill(order, address(venue), abi.encodeCall(MockVenue.failSilently, ()), 0);
    }

    function test_makerWithoutFundsCannotBeFilledAndOrderStaysLive() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        bytes32 orderHash = _place(order);
        vm.prank(maker);
        assertTrue(tokenA.transfer(keeper, 1e18));
        bytes memory data = _swapData(order, _forwarded(1e18), 2e18);
        vm.prank(keeper);
        vm.expectRevert();
        limit.fill(order, address(venue), data, 0);
        assertEq(uint8(limit.orderStatus(orderHash)), uint8(MoorLimit.Status.Live));
    }

    // ---------------------------------------------------------------- hostile venues

    function test_venueCannotReenter() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        _place(order);
        MoorLimit.Order memory other = _order(address(tokenA), address(tokenB), 1e18, 1, 0);

        bytes memory refill = abi.encodeCall(ReentrantVenue.refill, (limit, order, address(venue)));
        vm.prank(keeper);
        vm.expectRevert(MoorLimit.Reentrancy.selector);
        limit.fill(order, address(reentrant), refill, 0);

        bytes memory place = abi.encodeCall(ReentrantVenue.placeAgain, (limit, other));
        vm.prank(keeper);
        vm.expectRevert(MoorLimit.Reentrancy.selector);
        limit.fill(order, address(reentrant), place, 0);
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_venueCannotPullMoreThanApproved() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18) + 1, 2e18);
        vm.prank(keeper);
        vm.expectRevert();
        limit.fill(order, address(venue), data, 0);
        assertEq(tokenA.balanceOf(maker), 1e18);
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_venueThatPullsLessKeepsNoAllowanceAndInputIsRefunded() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        _place(order);
        uint256 pull = _forwarded(1e18) - 1000;
        _fill(order, address(venue), _swapData(order, pull, 2e18), 0);
        assertEq(tokenA.balanceOf(maker), 1000);
        assertEq(tokenB.balanceOf(maker), 2e18);
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_venueCannotTakeMakerFundsDirectly() public {
        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        _place(order);
        tokenA.mint(maker, 5e18);
        bytes memory data = abi.encodeCall(ThiefVenue.stealFrom, (address(tokenA), maker, 5e18));
        vm.prank(keeper);
        vm.expectRevert();
        limit.fill(order, address(thief), data, 0);
        assertEq(tokenA.balanceOf(maker), 6e18);
        _assertClean(address(tokenA), address(tokenB));
    }

    function test_refusesNativeOutsideANativeFill() public {
        vm.deal(keeper, 1 ether);
        vm.prank(keeper);
        (bool ok,) = address(limit).call{value: 1}("");
        assertFalse(ok);

        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 1, 0);
        _place(order);
        bytes memory data = abi.encodeCall(MockVenue.pushNative, (address(tokenA), _forwarded(1e18), 1 ether));
        vm.prank(keeper);
        vm.expectRevert(bytes("native send failed"));
        limit.fill(order, address(venue), data, 0);
        _assertClean(address(tokenA), NATIVE);
    }

    // ---------------------------------------------------------------- awkward tokens

    function test_usdtLikeTokenInAndOut() public {
        UsdtLikeToken usdt = new UsdtLikeToken();
        UsdtLikeToken usdtOut = new UsdtLikeToken();
        usdtOut.mint(address(venue), 1e12);

        for (uint256 i; i < 2; ++i) {
            MoorLimit.Order memory order = _order(address(usdt), address(usdtOut), 1e9, 1e9, 1e6);
            usdt.mint(maker, 1e9);
            vm.startPrank(maker);
            usdt.approve(address(limit), 0);
            usdt.approve(address(limit), 1e9);
            limit.place(order);
            vm.stopPrank();
            // The venue leaves part of its allowance unused, which USDT would trip over on the next fill.
            _fill(order, address(venue), _swapData(order, _forwarded(1e9) - 7, 2e9), 1e6);
            assertEq(usdt.allowance(address(limit), address(venue)), 0);
            assertEq(usdt.balanceOf(address(limit)), 0);
            assertEq(usdtOut.balanceOf(address(limit)), 0);
        }
        assertEq(usdtOut.balanceOf(maker), 2 * (2e9 - 1e6));
        assertEq(usdt.balanceOf(maker), 14);
    }

    function test_feeOnTransferInputPaysFeeOnReceivedAmount() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        MoorLimit.Order memory order = _order(address(fot), address(tokenB), 1e18, 1, 0);
        _place(order);
        uint256 received = 1e18 - 1e18 / 100;
        _fill(order, address(venue), _swapData(order, _forwarded(received), 2e18), 0);
        assertEq(fot.balanceOf(FEE_RECIPIENT), _fee(received) - _fee(received) / 100);
        assertEq(tokenB.balanceOf(maker), 2e18);
        _assertClean(address(fot), address(tokenB));
    }

    function test_feeOnTransferOutputIsMeasuredAtTheMaker() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        fot.mint(address(venue), 1e30);
        // 1000 from the venue lands as 990; 990 to the maker lands as 981.
        MoorLimit.Order memory order = _order(address(tokenA), address(fot), 1e18, 982, 0);
        _place(order);
        bytes memory data = _swapData(order, _forwarded(1e18), 1000);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.InsufficientOutput.selector, 981, 982));
        limit.fill(order, address(venue), data, 0);

        MoorLimit.Order memory ok = _order(address(tokenA), address(fot), 1e18, 981, 0);
        _place(ok);
        assertEq(_fill(ok, address(venue), _swapData(ok, _forwarded(1e18), 1000), 0), 981);
        _assertClean(address(tokenA), address(fot));
    }

    // ---------------------------------------------------------------- fixed configuration

    /// @dev The keeper writes the venue calldata, so `maxKeeperFee` caps only the fee paid by this contract. Any output
    ///      above `minAmountOut + keeperFee` can be routed to the keeper. `minAmountOut` is the maker's real floor.
    function test_keeperCanRouteSurplusAboveMinimumToItself() public {
        SkimmingVenue skimmer = new SkimmingVenue();
        address[] memory targets = new address[](1);
        targets[0] = address(skimmer);
        limit = new MoorLimit(FEE_RECIPIENT, FEE_BPS, targets);
        tokenB.mint(address(skimmer), 3000e18);

        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), 1e18, 2000e18, 1e18);
        _place(order);
        bytes memory data = abi.encodeCall(
            SkimmingVenue.swap, (address(tokenA), _forwarded(1e18), address(tokenB), 2001e18, 999e18, keeper)
        );

        _fill(order, address(skimmer), data, 1e18);

        assertEq(tokenB.balanceOf(maker), 2000e18, "maker gets exactly the floor");
        assertEq(tokenB.balanceOf(keeper), 1000e18, "keeper takes far more than maxKeeperFee");
        assertEq(tokenA.balanceOf(address(limit)), 0);
        assertEq(tokenB.balanceOf(address(limit)), 0);
        assertEq(tokenA.allowance(address(limit), address(skimmer)), 0);
    }

    function test_keeperCannotReenterWhenPaidInNative() public {
        ReentrantKeeper hostile = new ReentrantKeeper(limit);
        MoorLimit.Order memory order = _order(address(tokenA), NATIVE, 3000e18, 0.99 ether, 0.005 ether);
        MoorLimit.Order memory other = _order(address(tokenA), NATIVE, 3000e18, 0.99 ether, 0.005 ether);
        _place(order);
        _place(other);
        bytes memory data = _swapData(order, _forwarded(3000e18), 1 ether);

        vm.expectRevert(abi.encodeWithSelector(MoorLimit.NativeTransferFailed.selector, address(hostile)));
        hostile.fill(order, other, address(venue), data);

        assertEq(uint8(limit.orderStatus(limit.hashOrder(order))), uint8(MoorLimit.Status.Live));
        assertEq(uint8(limit.orderStatus(limit.hashOrder(other))), uint8(MoorLimit.Status.Live));
        _assertClean(address(tokenA), NATIVE);
    }

    function test_constructorRejectsBadArguments() public {
        address[] memory targets = new address[](1);
        targets[0] = address(venue);
        vm.expectRevert(MoorLimit.ZeroAddress.selector);
        new MoorLimit(address(0), 5, targets);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.FeeTooHigh.selector, 11));
        new MoorLimit(FEE_RECIPIENT, 11, targets);
        vm.expectRevert(MoorLimit.NoTargets.selector);
        new MoorLimit(FEE_RECIPIENT, 5, new address[](0));

        targets[0] = makeAddr("eoa");
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.InvalidTarget.selector, targets[0]));
        new MoorLimit(FEE_RECIPIENT, 5, targets);

        address[] memory dup = new address[](2);
        dup[0] = address(venue);
        dup[1] = address(venue);
        vm.expectRevert(abi.encodeWithSelector(MoorLimit.DuplicateTarget.selector, address(venue)));
        new MoorLimit(FEE_RECIPIENT, 5, dup);
    }

    function test_configurationIsFixed() public view {
        assertEq(limit.feeRecipient(), FEE_RECIPIENT);
        assertEq(limit.feeBps(), 5);
        assertEq(limit.MAX_FEE_BPS(), 10);
        address[] memory targets = limit.allowedTargets();
        assertEq(targets.length, 3);
        assertEq(targets[0], address(venue));
        assertTrue(limit.isAllowedTarget(address(thief)));
        assertFalse(limit.isAllowedTarget(address(unlisted)));
    }

    function test_hasNoPrivilegedFunctions() public {
        bytes[] memory calls = new bytes[](8);
        calls[0] = abi.encodeWithSignature("owner()");
        calls[1] = abi.encodeWithSignature("admin()");
        calls[2] = abi.encodeWithSignature("pause()");
        calls[3] = abi.encodeWithSignature("setFeeRecipient(address)", keeper);
        calls[4] = abi.encodeWithSignature("setFeeBps(uint256)", 0);
        calls[5] = abi.encodeWithSignature("addTarget(address)", keeper);
        calls[6] = abi.encodeWithSignature("upgradeTo(address)", keeper);
        calls[7] = abi.encodeWithSignature("rescue(address,address,uint256)", address(tokenA), keeper, 1);
        for (uint256 i; i < calls.length; ++i) {
            (bool ok,) = address(limit).call(calls[i]);
            assertFalse(ok);
        }
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_erc20Fill(uint256 amountIn, uint256 out, uint256 minOut, uint256 maxKeeperFee, uint256 keeperFee)
        public
    {
        amountIn = bound(amountIn, 1, 1e30);
        out = bound(out, 1, 1e30);
        minOut = bound(minOut, 1, 1e30);
        maxKeeperFee = bound(maxKeeperFee, 0, 1e30);
        keeperFee = bound(keeperFee, 0, maxKeeperFee);

        MoorLimit.Order memory order = _order(address(tokenA), address(tokenB), amountIn, minOut, maxKeeperFee);
        bytes32 orderHash = _place(order);
        bytes memory data = _swapData(order, _forwarded(amountIn), out);

        if (out <= keeperFee || out - keeperFee < minOut) {
            vm.prank(keeper);
            vm.expectRevert();
            limit.fill(order, address(venue), data, keeperFee);
            assertEq(uint8(limit.orderStatus(orderHash)), uint8(MoorLimit.Status.Live));
            assertEq(tokenA.balanceOf(maker), amountIn);
        } else {
            _fill(order, address(venue), data, keeperFee);
            assertEq(tokenB.balanceOf(maker), out - keeperFee);
            assertEq(tokenB.balanceOf(keeper), keeperFee);
            assertEq(tokenA.balanceOf(FEE_RECIPIENT), _fee(amountIn));
            assertEq(tokenA.balanceOf(maker), 0);
        }
        _assertClean(address(tokenA), address(tokenB));
    }

    function testFuzz_nativeFill(uint256 amountIn, uint256 out, uint256 keeperFee) public {
        amountIn = bound(amountIn, 1, 1e30);
        out = bound(out, 2, 1e27);
        keeperFee = bound(keeperFee, 0, out - 1);

        MoorLimit.Order memory order = _order(address(tokenA), NATIVE, amountIn, out - keeperFee, keeperFee);
        _place(order);
        _fill(order, address(venue), _swapData(order, _forwarded(amountIn), out), keeperFee);
        assertEq(maker.balance, out - keeperFee);
        assertEq(keeper.balance, keeperFee);
        _assertClean(address(tokenA), NATIVE);
    }
}
