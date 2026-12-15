// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IUniswapV3PoolOracle} from "../src/interfaces/IUniswapV3PoolOracle.sol";
import {RelayerRegistry} from "../src/RelayerRegistry.sol";
import {SafeTransfer} from "../src/libraries/SafeTransfer.sol";
import {FeeOnTransferToken, MockERC20, ReentrantToken} from "./mocks/MockTokens.sol";
import {FalseReturnToken, HollowToken} from "./mocks/RegistryMocks.sol";
import {UsdtLikeToken} from "./mocks/SwapMocks.sol";

contract RelayerRegistryTest is Test {
    uint256 internal constant MIN_STAKE = 1_000e18;
    uint64 internal constant DELAY = 7 days;
    string internal constant URL = "https://relay.example.org/v1";

    MockERC20 internal token;
    RelayerRegistry internal registry;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    event Registered(address indexed relayer, string url);
    event Staked(address indexed relayer, uint256 amount, uint256 staked);
    event UrlUpdated(address indexed relayer, string url);
    event UnstakeRequested(address indexed relayer, uint256 amount, uint256 pending, uint64 unlockAt);
    event UnstakeCancelled(address indexed relayer, uint256 amount, uint256 staked);
    event Withdrawn(address indexed relayer, uint256 amount);

    function setUp() public {
        token = new MockERC20();
        registry = new RelayerRegistry(
            address(token),
            MIN_STAKE,
            DELAY,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        _fund(alice, 10 * MIN_STAKE);
        _fund(bob, 10 * MIN_STAKE);
        _fund(carol, 10 * MIN_STAKE);
    }

    function _fund(address who, uint256 amount) internal {
        token.mint(who, amount);
        vm.prank(who);
        token.approve(address(registry), type(uint256).max);
    }

    function _register(address who, uint256 amount) internal {
        vm.prank(who);
        registry.register(URL, amount);
    }

    function _info(address who) internal view returns (RelayerRegistry.Relayer memory) {
        return registry.relayerInfo(who);
    }

    // ---- constructor ----

    function test_constructorStoresParameters() public view {
        assertEq(address(registry.stakeToken()), address(token));
        assertEq(registry.minStake(), MIN_STAKE);
        assertEq(registry.unstakeDelay(), DELAY);
        assertEq(registry.relayerCount(), 0);
    }

    function test_constructorRejectsZeroToken() public {
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.InvalidToken.selector, address(0)));
        new RelayerRegistry(
            address(0), MIN_STAKE, DELAY, RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
    }

    function test_constructorRejectsTokenWithoutCode() public {
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.InvalidToken.selector, alice));
        new RelayerRegistry(
            alice, MIN_STAKE, DELAY, RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
    }

    function test_constructorRejectsZeroMinStake() public {
        vm.expectRevert(RelayerRegistry.ZeroMinStake.selector);
        new RelayerRegistry(
            address(token), 0, DELAY, RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
    }

    function test_constructorRejectsZeroDelay() public {
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.InvalidUnstakeDelay.selector, uint64(0)));
        new RelayerRegistry(
            address(token), MIN_STAKE, 0, RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
    }

    function test_constructorRejectsDelayAboveMax() public {
        uint64 tooLong = 90 days + 1;
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.InvalidUnstakeDelay.selector, tooLong));
        new RelayerRegistry(
            address(token),
            MIN_STAKE,
            tooLong,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
    }

    function test_constructorAcceptsMaxDelay() public {
        RelayerRegistry r = new RelayerRegistry(
            address(token), 1, 90 days, RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        assertEq(r.unstakeDelay(), 90 days);
    }

    // ---- register ----

    function test_registerWithStakeIsActive() public {
        vm.expectEmit(address(registry));
        emit Registered(alice, URL);
        vm.expectEmit(address(registry));
        emit Staked(alice, MIN_STAKE, MIN_STAKE);
        _register(alice, MIN_STAKE);

        RelayerRegistry.Relayer memory r = _info(alice);
        assertTrue(r.registered);
        assertEq(r.url, URL);
        assertEq(r.staked, MIN_STAKE);
        assertEq(r.pending, 0);
        assertEq(r.unlockAt, 0);
        assertTrue(registry.isActive(alice));
        assertEq(token.balanceOf(address(registry)), MIN_STAKE);
        assertEq(registry.relayerCount(), 1);
        assertEq(registry.relayerAt(0), alice);
    }

    function test_registerWithoutStakeIsListedButInactive() public {
        vm.recordLogs();
        _register(alice, 0);
        assertEq(vm.getRecordedLogs().length, 1, "no Staked event for zero");
        assertTrue(_info(alice).registered);
        assertFalse(registry.isActive(alice));
        assertEq(registry.relayerCount(), 1);
    }

    function test_registerBelowMinStakeIsInactive() public {
        _register(alice, MIN_STAKE - 1);
        assertFalse(registry.isActive(alice));
    }

    function test_registerTwiceReverts() public {
        _register(alice, 0);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.AlreadyRegistered.selector, alice));
        registry.register(URL, 0);
    }

    function test_registerWithoutAllowanceReverts() public {
        address dave = makeAddr("dave");
        token.mint(dave, MIN_STAKE);
        vm.prank(dave);
        vm.expectRevert();
        registry.register(URL, MIN_STAKE);
        assertFalse(_info(dave).registered);
        assertEq(registry.relayerCount(), 0);
    }

    function test_registerRejectsEmptyUrl() public {
        vm.prank(alice);
        vm.expectRevert(RelayerRegistry.InvalidUrl.selector);
        registry.register("", MIN_STAKE);
    }

    function test_registerRejectsLongUrl() public {
        vm.prank(alice);
        vm.expectRevert(RelayerRegistry.InvalidUrl.selector);
        registry.register(_urlOfLength(257), MIN_STAKE);
    }

    function test_urlLengthBoundsAccepted() public {
        vm.prank(alice);
        registry.register(_urlOfLength(1), 0);
        vm.prank(alice);
        registry.setUrl(_urlOfLength(256));
        assertEq(bytes(_info(alice).url).length, 256);
    }

    function test_urlRejectsSpaceAndControlAndNonAscii() public {
        string[] memory bad = new string[](4);
        bad[0] = "https://a b";
        bad[1] = "https://a\nb";
        bad[2] = "https://a\x7f";
        bad[3] = unicode"https://é";
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(alice);
            vm.expectRevert(RelayerRegistry.InvalidUrl.selector);
            registry.register(bad[i], 0);
        }
    }

    function _urlOfLength(uint256 n) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i; i < n; ++i) {
            b[i] = "a";
        }
        return string(b);
    }

    // ---- stake ----

    function test_stakeTopsUpAndActivates() public {
        _register(alice, MIN_STAKE / 2);
        assertFalse(registry.isActive(alice));
        vm.expectEmit(address(registry));
        emit Staked(alice, MIN_STAKE / 2, MIN_STAKE);
        vm.prank(alice);
        registry.stake(MIN_STAKE / 2);
        assertTrue(registry.isActive(alice));
        assertEq(_info(alice).staked, MIN_STAKE);
    }

    function test_stakeRequiresRegistration() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.NotRegistered.selector, alice));
        registry.stake(MIN_STAKE);
    }

    function test_stakeRejectsZero() public {
        _register(alice, 0);
        vm.prank(alice);
        vm.expectRevert(RelayerRegistry.ZeroAmount.selector);
        registry.stake(0);
    }

    // ---- setUrl ----

    function test_setUrlUpdates() public {
        _register(alice, 0);
        string memory next = "https://other.example.org";
        vm.expectEmit(address(registry));
        emit UrlUpdated(alice, next);
        vm.prank(alice);
        registry.setUrl(next);
        assertEq(_info(alice).url, next);
    }

    function test_setUrlRequiresRegistration() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.NotRegistered.selector, alice));
        registry.setUrl(URL);
    }

    function test_setUrlRejectsInvalid() public {
        _register(alice, 0);
        vm.startPrank(alice);
        vm.expectRevert(RelayerRegistry.InvalidUrl.selector);
        registry.setUrl("");
        vm.expectRevert(RelayerRegistry.InvalidUrl.selector);
        registry.setUrl(_urlOfLength(257));
        vm.stopPrank();
    }

    // ---- unstake ----

    function test_requestUnstakeMovesToPendingAndDeactivates() public {
        _register(alice, MIN_STAKE);
        uint64 unlockAt = uint64(block.timestamp) + DELAY;
        vm.expectEmit(address(registry));
        emit UnstakeRequested(alice, 1, 1, unlockAt);
        vm.prank(alice);
        registry.requestUnstake(1);

        RelayerRegistry.Relayer memory r = _info(alice);
        assertEq(r.staked, MIN_STAKE - 1);
        assertEq(r.pending, 1);
        assertEq(r.unlockAt, unlockAt);
        assertFalse(registry.isActive(alice), "inactive at once");
        assertEq(token.balanceOf(address(registry)), MIN_STAKE);
    }

    function test_requestUnstakeAboveMinStakeKeepsActive() public {
        _register(alice, 2 * MIN_STAKE);
        vm.prank(alice);
        registry.requestUnstake(MIN_STAKE);
        assertTrue(registry.isActive(alice));
    }

    function test_requestUnstakeRejectsZero() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        vm.expectRevert(RelayerRegistry.ZeroAmount.selector);
        registry.requestUnstake(0);
    }

    function test_requestUnstakeRejectsMoreThanStaked() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.InsufficientStake.selector, MIN_STAKE + 1, MIN_STAKE));
        registry.requestUnstake(MIN_STAKE + 1);
    }

    function test_requestUnstakeRequiresRegistration() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.NotRegistered.selector, alice));
        registry.requestUnstake(1);
    }

    function test_secondRequestRestartsTimerForAllPending() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        registry.requestUnstake(100);
        vm.warp(block.timestamp + DELAY - 1);
        vm.prank(alice);
        registry.requestUnstake(50);
        uint64 restarted = uint64(block.timestamp) + DELAY;
        assertEq(_info(alice).unlockAt, restarted);
        assertEq(_info(alice).pending, 150);

        vm.warp(block.timestamp + 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.StillLocked.selector, restarted));
        registry.withdraw();

        vm.warp(restarted);
        vm.prank(alice);
        registry.withdraw();
        assertEq(token.balanceOf(alice), 10 * MIN_STAKE - MIN_STAKE + 150);
    }

    function test_withdrawTiming() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        registry.requestUnstake(MIN_STAKE);
        uint64 unlockAt = _info(alice).unlockAt;

        vm.warp(unlockAt - 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.StillLocked.selector, unlockAt));
        registry.withdraw();

        vm.warp(unlockAt);
        vm.expectEmit(address(registry));
        emit Withdrawn(alice, MIN_STAKE);
        vm.prank(alice);
        registry.withdraw();

        RelayerRegistry.Relayer memory r = _info(alice);
        assertEq(r.pending, 0);
        assertEq(r.unlockAt, 0);
        assertTrue(r.registered, "stays listed");
        assertEq(token.balanceOf(alice), 10 * MIN_STAKE);
        assertEq(token.balanceOf(address(registry)), 0);
    }

    function test_withdrawAfterUnlock() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        registry.requestUnstake(MIN_STAKE);
        vm.warp(block.timestamp + DELAY + 30 days);
        vm.prank(alice);
        registry.withdraw();
        assertEq(token.balanceOf(alice), 10 * MIN_STAKE);
    }

    function test_withdrawWithNothingPendingReverts() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        vm.expectRevert(RelayerRegistry.NothingPending.selector);
        registry.withdraw();
    }

    function test_withdrawTwiceReverts() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        registry.requestUnstake(MIN_STAKE);
        vm.warp(block.timestamp + DELAY);
        vm.startPrank(alice);
        registry.withdraw();
        vm.expectRevert(RelayerRegistry.NothingPending.selector);
        registry.withdraw();
        vm.stopPrank();
    }

    function test_withdrawRequiresRegistration() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.NotRegistered.selector, alice));
        registry.withdraw();
    }

    function test_cancelUnstakeRestoresStake() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        registry.requestUnstake(400);
        assertFalse(registry.isActive(alice));

        vm.expectEmit(address(registry));
        emit UnstakeCancelled(alice, 400, MIN_STAKE);
        vm.prank(alice);
        registry.cancelUnstake();

        RelayerRegistry.Relayer memory r = _info(alice);
        assertEq(r.staked, MIN_STAKE);
        assertEq(r.pending, 0);
        assertEq(r.unlockAt, 0);
        assertTrue(registry.isActive(alice));
    }

    function test_cancelUnstakeWithNothingPendingReverts() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        vm.expectRevert(RelayerRegistry.NothingPending.selector);
        registry.cancelUnstake();
    }

    function test_cancelUnstakeRequiresRegistration() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.NotRegistered.selector, alice));
        registry.cancelUnstake();
    }

    function test_relayersCannotTouchEachOthersStake() public {
        _register(alice, MIN_STAKE);
        _register(bob, 0);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.InsufficientStake.selector, 1, 0));
        registry.requestUnstake(1);
        assertEq(_info(alice).staked, MIN_STAKE);
    }

    function test_reRegisterAfterFullExitIsRejectedButStakingAgainWorks() public {
        _register(alice, MIN_STAKE);
        vm.prank(alice);
        registry.requestUnstake(MIN_STAKE);
        vm.warp(block.timestamp + DELAY);
        vm.startPrank(alice);
        registry.withdraw();
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.AlreadyRegistered.selector, alice));
        registry.register(URL, MIN_STAKE);
        registry.stake(MIN_STAKE);
        vm.stopPrank();
        assertTrue(registry.isActive(alice));
        assertEq(registry.relayerCount(), 1, "listed once");
    }

    // ---- enumeration ----

    function test_enumerationIsAppendOnlyAndPaginates() public {
        _register(alice, MIN_STAKE);
        _register(bob, 0);
        _register(carol, MIN_STAKE);
        assertEq(registry.relayerCount(), 3);
        assertEq(registry.relayerAt(0), alice);
        assertEq(registry.relayerAt(1), bob);
        assertEq(registry.relayerAt(2), carol);

        address[] memory all = registry.activeRelayers(0, 10);
        assertEq(all.length, 2);
        assertEq(all[0], alice);
        assertEq(all[1], carol);

        address[] memory first = registry.activeRelayers(0, 2);
        assertEq(first.length, 1);
        assertEq(first[0], alice);
        address[] memory second = registry.activeRelayers(2, 2);
        assertEq(second.length, 1);
        assertEq(second[0], carol);

        assertEq(registry.activeRelayers(3, 10).length, 0);
        assertEq(registry.activeRelayers(100, 10).length, 0);
        assertEq(registry.activeRelayers(0, 0).length, 0);
        assertEq(registry.activeRelayers(1, type(uint256).max).length, 1);

        vm.prank(alice);
        registry.requestUnstake(MIN_STAKE);
        assertEq(registry.relayerCount(), 3, "inactive relayers stay listed");
        assertEq(registry.relayerAt(0), alice);
        all = registry.activeRelayers(0, 10);
        assertEq(all.length, 1);
        assertEq(all[0], carol);
    }

    function test_relayerAtOutOfRangeReverts() public {
        vm.expectRevert();
        registry.relayerAt(0);
    }

    function test_unknownRelayerIsInactive() public view {
        assertFalse(registry.isActive(alice));
        RelayerRegistry.Relayer memory r = _info(alice);
        assertFalse(r.registered);
        assertEq(r.staked, 0);
        assertEq(bytes(r.url).length, 0);
    }

    // ---- token handling ----

    function test_feeOnTransferTokenCreditsWhatArrived() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        RelayerRegistry r = new RelayerRegistry(
            address(fot),
            MIN_STAKE,
            DELAY,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        fot.mint(alice, 2 * MIN_STAKE);
        vm.startPrank(alice);
        fot.approve(address(r), type(uint256).max);
        r.register(URL, MIN_STAKE);
        uint256 credited = MIN_STAKE - MIN_STAKE / 100;
        assertEq(r.relayerInfo(alice).staked, credited);
        assertEq(fot.balanceOf(address(r)), credited);
        assertFalse(r.isActive(alice), "below minimum after the transfer fee");

        r.stake(MIN_STAKE / 10);
        uint256 total = credited + MIN_STAKE / 10 - MIN_STAKE / 1000;
        assertEq(r.relayerInfo(alice).staked, total);
        assertTrue(r.isActive(alice));

        r.requestUnstake(total);
        vm.warp(block.timestamp + DELAY);
        r.withdraw();
        vm.stopPrank();
        assertEq(fot.balanceOf(address(r)), 0, "registry never owes more than it holds");
    }

    function test_tokenWithoutReturnValueWorks() public {
        UsdtLikeToken usdt = new UsdtLikeToken();
        RelayerRegistry r = new RelayerRegistry(
            address(usdt),
            MIN_STAKE,
            DELAY,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        usdt.mint(alice, MIN_STAKE);
        vm.startPrank(alice);
        usdt.approve(address(r), MIN_STAKE);
        r.register(URL, MIN_STAKE);
        assertTrue(r.isActive(alice));
        r.requestUnstake(MIN_STAKE);
        vm.warp(block.timestamp + DELAY);
        r.withdraw();
        vm.stopPrank();
        assertEq(usdt.balanceOf(alice), MIN_STAKE);
    }

    function test_tokenReturningFalseReverts() public {
        FalseReturnToken f = new FalseReturnToken();
        RelayerRegistry r = new RelayerRegistry(
            address(f), MIN_STAKE, DELAY, RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(SafeTransfer.TokenCallFailed.selector, address(f)));
        r.register(URL, MIN_STAKE);
    }

    function test_depositThatDeliversNothingReverts() public {
        HollowToken hollow = new HollowToken();
        RelayerRegistry r = new RelayerRegistry(
            address(hollow),
            MIN_STAKE,
            DELAY,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        hollow.mint(alice, MIN_STAKE);
        vm.startPrank(alice);
        hollow.approve(address(r), MIN_STAKE);
        vm.expectRevert(RelayerRegistry.NothingReceived.selector);
        r.register(URL, MIN_STAKE);
        vm.stopPrank();
    }

    function test_reentrantTokenCannotReenter() public {
        ReentrantToken evil = new ReentrantToken();
        RelayerRegistry r = new RelayerRegistry(
            address(evil),
            MIN_STAKE,
            DELAY,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        evil.mint(alice, 2 * MIN_STAKE);
        vm.prank(alice);
        evil.approve(address(r), type(uint256).max);

        evil.arm(address(r), abi.encodeCall(RelayerRegistry.stake, (1)));
        vm.prank(alice);
        vm.expectRevert(RelayerRegistry.Reentrancy.selector);
        r.register(URL, MIN_STAKE);

        evil.arm(address(0), "");
        vm.prank(alice);
        r.register(URL, MIN_STAKE);
        vm.prank(alice);
        r.requestUnstake(MIN_STAKE);
        vm.warp(block.timestamp + DELAY);

        evil.arm(address(r), abi.encodeCall(RelayerRegistry.withdraw, ()));
        vm.prank(alice);
        vm.expectRevert(RelayerRegistry.Reentrancy.selector);
        r.withdraw();
        assertEq(r.relayerInfo(alice).pending, MIN_STAKE);
        assertEq(evil.balanceOf(address(r)), MIN_STAKE);
    }

    function test_rejectsEther() public {
        (bool ok,) = address(registry).call{value: 1}("");
        assertFalse(ok);
    }

    // ---- fuzz ----

    function testFuzz_stakeUnstakeRoundTrip(uint256 stakeAmount, uint256 unstakeAmount, uint32 wait) public {
        stakeAmount = bound(stakeAmount, 0, 10 * MIN_STAKE);
        unstakeAmount = bound(unstakeAmount, 1, 10 * MIN_STAKE);
        _register(alice, stakeAmount);
        assertEq(registry.isActive(alice), stakeAmount >= MIN_STAKE);

        vm.prank(alice);
        if (unstakeAmount > stakeAmount) {
            vm.expectRevert(
                abi.encodeWithSelector(RelayerRegistry.InsufficientStake.selector, unstakeAmount, stakeAmount)
            );
            registry.requestUnstake(unstakeAmount);
            return;
        }
        registry.requestUnstake(unstakeAmount);
        assertEq(registry.isActive(alice), stakeAmount - unstakeAmount >= MIN_STAKE);
        assertEq(token.balanceOf(address(registry)), stakeAmount);

        vm.warp(block.timestamp + wait);
        uint64 unlockAt = _info(alice).unlockAt;
        vm.prank(alice);
        if (wait < DELAY) {
            vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.StillLocked.selector, unlockAt));
            registry.withdraw();
            return;
        }
        registry.withdraw();
        assertEq(token.balanceOf(address(registry)), stakeAmount - unstakeAmount);
        assertEq(token.balanceOf(alice), 10 * MIN_STAKE - stakeAmount + unstakeAmount);
    }
}
