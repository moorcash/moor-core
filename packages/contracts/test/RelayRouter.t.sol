// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Proxies} from "./helpers/Proxies.sol";
import {IUniswapV3PoolOracle} from "../src/interfaces/IUniswapV3PoolOracle.sol";
import {RelayRouter} from "../src/RelayRouter.sol";
import {RelayerRegistry} from "../src/RelayerRegistry.sol";
import {Pool} from "../src/pool/Pool.sol";
import {MockERC20} from "./mocks/MockTokens.sol";
import {MockPriceOracle, MockRelayPool, RefusingRelayer} from "./mocks/RelayMocks.sol";

contract RelayRouterTest is Test, Proxies {
    uint256 internal constant MIN_STAKE = 1_000e18;
    uint16 internal constant BURN_BPS = 1_000; // 10% of each relayer fee
    uint32 internal constant WINDOW = 30 minutes;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    MockERC20 internal moor;
    MockERC20 internal weth;
    MockPriceOracle internal oracle;
    RelayerRegistry internal registry;
    RelayRouter internal router;
    MockRelayPool internal pool;
    address internal relayer = makeAddr("relayer");

    function setUp() public {
        moor = new MockERC20();
        weth = new MockERC20();
        oracle = new MockPriceOracle(address(moor), address(weth));
        registry = _newRegistry(address(moor), MIN_STAKE, 7 days, _burn(BURN_BPS, WINDOW));
        router = RelayRouter(payable(registry.router()));
        pool = new MockRelayPool();
        vm.deal(address(pool), 100 ether);

        moor.mint(relayer, 10_000e18);
        vm.startPrank(relayer);
        moor.approve(address(registry), type(uint256).max);
        registry.register("https://relayer.example", 5_000e18);
        vm.stopPrank();
    }

    function _burn(uint16 bps, uint32 window) internal view returns (RelayerRegistry.BurnConfig memory) {
        return RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(oracle)), address(weth), bps, window);
    }

    function _ext(uint256 fee) internal pure returns (Pool.ExtData memory e) {
        e.relayerFee = fee;
    }

    function _send(uint256 fee) internal {
        Pool.Transaction memory txn;
        bytes[5] memory c;
        vm.prank(relayer);
        router.transact(Pool(payable(address(pool))), txn, _ext(fee), c);
    }

    function test_deploysOneRouterWiredToTheRegistry() public view {
        assertEq(address(router.registry()), address(registry));
        assertEq(address(router.priceOracle()), address(oracle));
        assertEq(router.stakeToken(), address(moor));
        assertEq(router.wrappedNative(), address(weth));
        assertEq(router.burnBps(), BURN_BPS);
        assertEq(router.twapWindow(), WINDOW);
    }

    function test_burnsTheFeeShareInMoorAndForwardsTheFee() public {
        // Tick 0: 1 WETH = 1 MOOR, so the burn is exactly 10% of the fee.
        uint256 fee = 0.002 ether;
        _send(fee);
        assertEq(relayer.balance, fee);
        assertEq(address(router).balance, 0);
        assertEq(moor.balanceOf(DEAD), 0.0002 ether);
        assertEq(registry.relayerInfo(relayer).staked, 5_000e18 - 0.0002 ether);
    }

    function test_pricesTheBurnAtTheTimeWeightedTick() public {
        // tick 69082 is about 1,000 token1 per token0. Burn = 0.1 ETH * 10% in MOOR at that price.
        oracle.setTick(69_082);
        uint256 expected = router.burnAmount(1 ether);
        bool moorIsToken0 = address(moor) < address(weth);
        // 1 WETH buys about 1,000 MOOR when WETH is token0, about 1/1,000 when MOOR is token0.
        if (moorIsToken0) assertApproxEqRel(expected, 0.1 ether / 1_000, 1e15);
        else assertApproxEqRel(expected, 0.1 ether * 1_000, 1e15);
        _send(1 ether);
        assertEq(moor.balanceOf(DEAD), expected);
    }

    function test_burnsNothingWhenThereIsNoFee() public {
        _send(0);
        assertEq(moor.balanceOf(DEAD), 0);
        assertEq(registry.relayerInfo(relayer).staked, 5_000e18);
    }

    function test_swapBurnsAndForwardsLikeTransact() public {
        Pool.Transaction memory txn;
        Pool.SwapData memory s;
        bytes[5] memory c;
        vm.prank(relayer);
        router.swap(Pool(payable(address(pool))), txn, _ext(1 ether), s, c, "");
        assertEq(relayer.balance, 1 ether);
        assertEq(moor.balanceOf(DEAD), 0.1 ether);
    }

    function test_refusesARelayerWhoseStakeCannotCoverTheBurn() public {
        address poor = makeAddr("poor");
        Pool.Transaction memory txn;
        bytes[5] memory c;
        vm.prank(poor);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.InsufficientStake.selector, 0.1 ether, 0));
        router.transact(Pool(payable(address(pool))), txn, _ext(1 ether), c);
    }

    function test_burnDoesNotTouchStakeAlreadyPendingWithdrawal() public {
        vm.prank(relayer);
        registry.requestUnstake(5_000e18);
        Pool.Transaction memory txn;
        bytes[5] memory c;
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(RelayerRegistry.InsufficientStake.selector, 0.1 ether, 0));
        router.transact(Pool(payable(address(pool))), txn, _ext(1 ether), c);
    }

    function test_aFailedPoolCallUndoesTheBurn() public {
        pool.setFail(true);
        Pool.Transaction memory txn;
        bytes[5] memory c;
        vm.prank(relayer);
        vm.expectRevert("pool refused");
        router.transact(Pool(payable(address(pool))), txn, _ext(1 ether), c);
        assertEq(registry.relayerInfo(relayer).staked, 5_000e18);
    }

    function test_stopsWhenThePriceHistoryIsTooShort() public {
        oracle.setTooYoung(true);
        Pool.Transaction memory txn;
        bytes[5] memory c;
        vm.prank(relayer);
        vm.expectRevert(bytes("OLD"));
        router.transact(Pool(payable(address(pool))), txn, _ext(1 ether), c);
    }

    function test_onlyTheRouterCanBurn() public {
        vm.expectRevert(RelayerRegistry.OnlyRouter.selector);
        registry.burnFor(relayer, 1);
        RelayerRegistry plain = _newRegistry(
            address(moor),
            MIN_STAKE,
            7 days,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        assertEq(plain.router(), address(0));
        vm.expectRevert(RelayerRegistry.OnlyRouter.selector);
        plain.burnFor(relayer, 1);
        vm.prank(address(0));
        vm.expectRevert(RelayerRegistry.OnlyRouter.selector);
        plain.burnFor(relayer, 1);
    }

    function test_refusesNativeCoinOutsideARelay() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(router).call{value: 1}("");
        assertFalse(ok);
    }

    function test_refusesReentry() public {
        pool.setReenter(address(router));
        Pool.Transaction memory txn;
        bytes[5] memory c;
        vm.prank(relayer);
        vm.expectRevert(RelayRouter.Reentrancy.selector);
        router.transact(Pool(payable(address(pool))), txn, _ext(1 ether), c);
    }

    function test_revertsWhenTheRelayerRefusesTheFee() public {
        RefusingRelayer r = new RefusingRelayer();
        moor.mint(address(r), 2_000e18);
        vm.startPrank(address(r));
        moor.approve(address(registry), type(uint256).max);
        registry.register("https://refusing.example", 2_000e18);
        vm.stopPrank();
        Pool.Transaction memory txn;
        bytes[5] memory c;
        (bool ok, bytes memory ret) = r.call(
            address(router), abi.encodeCall(RelayRouter.transact, (Pool(payable(address(pool))), txn, _ext(1 ether), c))
        );
        assertFalse(ok);
        assertEq(bytes4(ret), RelayRouter.ForwardFailed.selector);
    }

    function test_rejectsBadBurnConfigs() public {
        MockERC20 other = new MockERC20();
        MockPriceOracle wrongPair = new MockPriceOracle(address(other), address(weth));
        RelayerRegistry.BurnConfig[6] memory bad = [
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(wrongPair)), address(weth), BURN_BPS, WINDOW),
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(oracle)), address(0), BURN_BPS, WINDOW),
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(oracle)), address(weth), 0, WINDOW),
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(oracle)), address(weth), 10_001, WINDOW),
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(oracle)), address(weth), BURN_BPS, 4 minutes),
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(makeAddr("eoa")), address(weth), BURN_BPS, WINDOW)
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(RelayerRegistry.InvalidBurnConfig.selector);
            _newRegistry(address(moor), MIN_STAKE, 7 days, bad[i]);
        }
    }

    function testFuzz_burnNeverExceedsTheConfiguredShareAtParity(uint128 fee) public view {
        assertEq(router.burnAmount(fee), uint256(fee) * BURN_BPS / 10_000);
    }
}
