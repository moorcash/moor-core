// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Governance} from "../../src/governance/Governance.sol";
import {IERC20Minimal} from "../../src/interfaces/IERC20Minimal.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {IPoolManager, IUniswapV2Factory, IUniswapV3Factory} from "../../src/interfaces/IUniswap.sol";
import {RouteExecutor} from "../../src/pool/RouteExecutor.sol";
import {SwapAdapter} from "../../src/pool/SwapAdapter.sol";
import {MockBondingCurve, RouteProbe} from "../mocks/LaunchpadMocks.sol";
import {MockERC20} from "../mocks/MockTokens.sol";
import {MockWETH9} from "../mocks/PrivateSwapMocks.sol";
import {MockUniswapFactory, MockV2Pair} from "../mocks/UniswapMocks.sol";

/// @notice ADR-0047 calls hops: a route of arbitrary calls run in a clone made for that hop alone, with fallback
///         options, against a launchpad-style curve quoted in the native coin, and every way a route could try to reach
///         MOOR or leave something behind.
contract RouteExecutorTest is Test {
    uint24 internal constant V2 = 0x800000;
    uint24 internal constant CALLS = 0xC00000;
    uint256 internal constant NONE = type(uint256).max;
    uint256 internal constant RATE = 1000;

    MockWETH9 internal weth = new MockWETH9();
    MockUniswapFactory internal factory = new MockUniswapFactory();
    SwapAdapter internal adapter;
    MockERC20 internal meme = new MockERC20();
    MockBondingCurve internal curve;
    address internal vaultOut = makeAddr("output vault");

    function setUp() public {
        Governance governance = new Governance(address(this));
        bytes memory init = abi.encodeCall(
            SwapAdapter.initialize,
            (
                IUniswapV2Factory(address(factory)),
                IUniswapV3Factory(address(factory)),
                IPoolManager(address(factory)),
                IWETH9(address(weth)),
                address(governance)
            )
        );
        adapter = SwapAdapter(payable(address(new ERC1967Proxy(address(new SwapAdapter()), init))));
        curve = new MockBondingCurve(meme, RATE);
        vm.deal(address(curve), 100 ether);
    }

    function test_buysOnACurveWithTheNativeCoin() public {
        uint256 out = _swap(address(weth), _buyRoute(), address(meme), 1 ether, 1);
        assertEq(out, (1 ether * RATE * 99) / 100);
        assertEq(meme.balanceOf(vaultOut), out);
        _assertAdapterEmpty();
    }

    function test_sellsOnACurveAndWrapsTheNativeOutput() public {
        meme.mint(address(this), 10_000 ether);
        uint256 out = _swap(address(meme), _sellRoute(), address(weth), 10_000 ether, 1);
        assertEq(out, (10 ether * 99) / 100);
        assertEq(weth.balanceOf(vaultOut), out);
        _assertAdapterEmpty();
    }

    /// @dev A curve that graduated stops trading; the route's second option buys elsewhere instead.
    function test_fallsBackWhenTheFirstOptionReverts() public {
        curve.configure(true, false, 0);
        MockERC20 other = meme;
        MockV2Pair pair = new MockV2Pair(address(weth), address(other));
        other.mint(address(pair), 1_000_000 ether);
        vm.deal(address(this), 1000 ether);
        weth.deposit{value: 1000 ether}();
        weth.transfer(address(pair), 1000 ether);
        pair.sync();

        RouteExecutor.Call[][] memory options = new RouteExecutor.Call[][](2);
        options[0] = _buyRoute()[0];
        options[1] = new RouteExecutor.Call[](2);
        options[1][0] = _call(address(weth), abi.encodeCall(IERC20Minimal.transfer, (address(pair), 0)), 36, NONE);
        // The pair pays a fixed 900 tokens, well under what 1 WETH buys there, to the clone.
        options[1][1] = _call(address(pair), _pairSwap(pair, 900 ether), NONE, 68);
        uint256 out = _swap(address(weth), options, address(other), 1 ether, 1);
        assertEq(out, 900 ether);
        _assertAdapterEmpty();
    }

    /// @dev A curve that caps a buy and refunds the rest: what the first hop did not spend goes back to the caller.
    function test_returnsWhatTheFirstHopDidNotSpend() public {
        curve.configure(false, false, 0.25 ether);
        uint256 before = weth.balanceOf(address(this));
        _fund(1 ether);
        weth.approve(address(adapter), 1 ether);
        adapter.exactInput(
            ISwapRouter02.ExactInputParams(_path(address(weth), _buyRoute(), address(meme)), vaultOut, 1 ether, 1)
        );
        assertEq(weth.balanceOf(address(this)) - before, 0.75 ether);
        assertEq(meme.balanceOf(vaultOut), (0.25 ether * RATE * 99) / 100);
        _assertAdapterEmpty();
    }

    function test_aVenueThatRefusesContractsMakesTheRouteFail() public {
        curve.configure(false, true, 0);
        _fund(1 ether);
        weth.approve(address(adapter), 1 ether);
        vm.expectRevert(RouteExecutor.RouteFailed.selector);
        adapter.exactInput(
            ISwapRouter02.ExactInputParams(_path(address(weth), _buyRoute(), address(meme)), vaultOut, 1 ether, 1)
        );
    }

    function test_minOutHoldsAtTheRecipient() public {
        _fund(1 ether);
        weth.approve(address(adapter), 1 ether);
        uint256 expected = (1 ether * RATE * 99) / 100;
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.InsufficientOutput.selector, expected, expected + 1));
        adapter.exactInput(
            ISwapRouter02.ExactInputParams(
                _path(address(weth), _buyRoute(), address(meme)), vaultOut, 1 ether, expected + 1
            )
        );
    }

    /// @dev A route may not call the vaults of its own swap, the adapter or the executor; every such option fails.
    function test_aRouteCannotTargetTheSwapsVaultsOrTheAdapter() public {
        address[3] memory targets = [address(this), vaultOut, address(adapter)];
        for (uint256 i; i < targets.length; ++i) {
            RouteExecutor.Call[][] memory options = new RouteExecutor.Call[][](1);
            options[0] = new RouteExecutor.Call[](1);
            options[0][0] = _call(targets[i], "", NONE, NONE);
            _fund(1 ether);
            weth.approve(address(adapter), 1 ether);
            vm.expectRevert(RouteExecutor.RouteFailed.selector);
            adapter.exactInput(
                ISwapRouter02.ExactInputParams(_path(address(weth), options, address(meme)), vaultOut, 1 ether, 1)
            );
        }
    }

    /// @dev Every calls hop gets a contract of its own, so an allowance or state one route leaves cannot reach another.
    function test_eachHopRunsInAFreshClone() public {
        RouteProbe probe = new RouteProbe();
        for (uint256 i; i < 2; ++i) {
            RouteExecutor.Call[][] memory options = _buyRoute();
            RouteExecutor.Call[] memory calls = new RouteExecutor.Call[](3);
            calls[0] = _call(address(probe), abi.encodeCall(RouteProbe.record, ()), NONE, NONE);
            calls[1] = options[0][0];
            calls[2] = options[0][1];
            options[0] = calls;
            _swap(address(weth), options, address(meme), 1 ether, 1);
        }
        assertEq(probe.callerCount(), 2);
        assertTrue(probe.callers(0) != probe.callers(1));
        assertTrue(probe.callers(0) != address(adapter));
    }

    function test_onlyTheAdapterRunsAClone() public {
        RouteExecutor implementation = adapter.routeExecutor();
        RouteExecutor.Call[][] memory options;
        vm.expectRevert(abi.encodeWithSelector(RouteExecutor.NotAdapter.selector, address(this)));
        implementation.run(address(weth), address(meme), new address[](0), options);
        vm.expectRevert(abi.encodeWithSelector(RouteExecutor.NotSelf.selector, address(this)));
        implementation.attempt(new RouteExecutor.Call[](0), new address[](0), 0);
    }

    /// @dev Calls hops mix with typed hops: WETH -(calls: curve)-> MEME -(v2)-> USD.
    function test_mixesWithTypedHops() public {
        MockERC20 usd = new MockERC20();
        MockV2Pair pair = new MockV2Pair(address(meme), address(usd));
        meme.mint(address(pair), 1_000_000 ether);
        usd.mint(address(pair), 1_000_000 ether);
        pair.sync();
        factory.setPair(address(meme), address(usd), address(pair));
        bytes memory route = abi.encode(_buyRoute());
        bytes memory path =
            abi.encodePacked(address(weth), CALLS, uint24(route.length), route, address(meme), V2, address(usd));
        _fund(1 ether);
        weth.approve(address(adapter), 1 ether);
        uint256 out = adapter.exactInput(ISwapRouter02.ExactInputParams(path, vaultOut, 1 ether, 1));
        assertGt(out, 0);
        assertEq(usd.balanceOf(vaultOut), out);
        _assertAdapterEmpty();
        assertEq(meme.balanceOf(address(adapter)), 0);
    }

    // ---- helpers ----

    function _buyRoute() internal view returns (RouteExecutor.Call[][] memory options) {
        options = new RouteExecutor.Call[][](1);
        options[0] = new RouteExecutor.Call[](2);
        options[0][0] = _call(address(weth), abi.encodeCall(IWETH9.withdraw, (0)), 4, NONE);
        options[0][1] = _call(address(curve), abi.encodeCall(MockBondingCurve.buy, (0, 0, address(0))), 4, 68);
        options[0][1].valueIsAmount = true;
    }

    function _sellRoute() internal view returns (RouteExecutor.Call[][] memory options) {
        options = new RouteExecutor.Call[][](1);
        options[0] = new RouteExecutor.Call[](2);
        options[0][0] = _call(address(meme), abi.encodeCall(IERC20Minimal.approve, (address(curve), 0)), 36, NONE);
        options[0][1] = _call(address(curve), abi.encodeCall(MockBondingCurve.sell, (0, 0, address(0))), 4, 68);
    }

    function _call(address target, bytes memory data, uint256 amountOffset, uint256 selfOffset)
        internal
        pure
        returns (RouteExecutor.Call memory)
    {
        return RouteExecutor.Call(target, 0, data, amountOffset, selfOffset, false);
    }

    /// @dev pair.swap paying `out` of the non-WETH token, to an address the executor fills in (its own).
    function _pairSwap(MockV2Pair pair, uint256 out) internal view returns (bytes memory) {
        (uint256 out0, uint256 out1) = pair.token0() == address(weth) ? (uint256(0), out) : (out, uint256(0));
        return abi.encodeCall(MockV2Pair.swap, (out0, out1, address(0), bytes("")));
    }

    function _path(address tokenIn, RouteExecutor.Call[][] memory options, address tokenOut)
        internal
        pure
        returns (bytes memory)
    {
        bytes memory route = abi.encode(options);
        return abi.encodePacked(tokenIn, CALLS, uint24(route.length), route, tokenOut);
    }

    function _swap(
        address tokenIn,
        RouteExecutor.Call[][] memory options,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut
    ) internal returns (uint256) {
        if (tokenIn == address(weth)) _fund(amountIn);
        IERC20Minimal(tokenIn).approve(address(adapter), amountIn);
        return adapter.exactInput(
            ISwapRouter02.ExactInputParams(_path(tokenIn, options, tokenOut), vaultOut, amountIn, minOut)
        );
    }

    function _fund(uint256 amount) internal {
        vm.deal(address(this), address(this).balance + amount);
        weth.deposit{value: amount}();
    }

    function _assertAdapterEmpty() internal view {
        assertEq(weth.balanceOf(address(adapter)), 0);
        assertEq(address(adapter).balance, 0);
    }

    receive() external payable {}
}
