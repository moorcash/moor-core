// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Governance} from "../../src/governance/Governance.sol";
import {GovernedUpgradeable} from "../../src/governance/GovernedUpgradeable.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {IPoolManager, IUniswapV2Factory, IUniswapV3Factory} from "../../src/interfaces/IUniswap.sol";
import {SwapAdapter} from "../../src/pool/SwapAdapter.sol";
import {FeeOnTransferToken, MockERC20, ReentrantToken} from "../mocks/MockTokens.sol";
import {MockWETH9} from "../mocks/PrivateSwapMocks.sol";
import {CallbackAttacker, MockUniswapFactory, MockV2Pair, MockV3Pool} from "../mocks/UniswapMocks.sol";

/// @notice ADR-0047: the adapter's path format, its measured amounts, and every way a caller, token or pool could try
///         to take more than the swap or leave funds behind. Live Uniswap pools are covered in the fork tests.
contract SwapAdapterTest is Test {
    uint24 internal constant V2 = 0x800000;
    uint256 internal constant RESERVE = 1_000_000e18;
    uint256 internal constant AMOUNT = 1_000e18;

    Governance internal governance = new Governance(address(this));
    MockUniswapFactory internal factory = new MockUniswapFactory();
    MockWETH9 internal weth = new MockWETH9();
    SwapAdapter internal adapter;
    MockERC20 internal a = new MockERC20();
    MockERC20 internal b = new MockERC20();

    function setUp() public {
        adapter = _deploy(address(factory), address(factory), address(factory));
        _pair(address(a), address(b), 1_000_000e18, 1_000_000e18);
    }

    function test_v2HopPaysTheConstantProductOutputToTheRecipient() public {
        uint256 out = _swap(address(a), abi.encodePacked(address(a), V2, address(b)), 1_000e18, 1);
        // 1,000 in at 0.30% against 1,000,000 / 1,000,000.
        uint256 expected = _v2Out(AMOUNT, RESERVE, RESERVE);
        assertEq(out, expected);
        assertEq(b.balanceOf(address(this)), expected);
        _assertEmpty(address(a), address(b));
    }

    function test_twoV2HopsChainTheMeasuredOutput() public {
        MockERC20 c = new MockERC20();
        _pair(address(b), address(c), 500_000e18, 2_000_000e18);
        uint256 out = _swap(address(a), abi.encodePacked(address(a), V2, address(b), V2, address(c)), 100e18, 1);
        assertGt(out, 390e18);
        assertLt(out, 400e18);
        _assertEmpty(address(a), address(b));
        assertEq(c.balanceOf(address(adapter)), 0);
    }

    /// @dev A fee-on-transfer token loses 1% on every move: the adapter swaps what arrived and reports what the
    ///      recipient actually got, never the nominal amounts.
    function test_feeOnTransferTokensAreMeasuredAtEveryStep() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        _pair(address(fot), address(b), 1_000_000e18, 1_000_000e18);
        uint256 outFromFot = _swap(address(fot), abi.encodePacked(address(fot), V2, address(b)), 1_000e18, 1);
        assertLt(outFromFot, (1_000e18 * 99) / 100);

        uint256 before = fot.balanceOf(address(this));
        uint256 outToFot = _swap(address(b), abi.encodePacked(address(b), V2, address(fot)), 1_000e18, 1);
        assertEq(fot.balanceOf(address(this)) - before, outToFot);
        _assertEmpty(address(fot), address(b));
    }

    function test_minOutIsMeasuredAtTheRecipient() public {
        uint256 expected = _v2Out(AMOUNT, RESERVE, RESERVE);
        a.mint(address(this), 1_000e18);
        a.approve(address(adapter), 1_000e18);
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.InsufficientOutput.selector, expected, expected + 1));
        adapter.exactInput(
            ISwapRouter02.ExactInputParams(
                abi.encodePacked(address(a), V2, address(b)), address(this), 1_000e18, expected + 1
            )
        );
    }

    function test_aV3PoolThatTakesLessThanTheInputRevertsTheSwap() public {
        MockV3Pool pool = _v3(500);
        pool.configure(9_000, true);
        a.mint(address(this), 100e18);
        a.approve(address(adapter), 100e18);
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.PartialFill.selector, 100e18, 90e18));
        adapter.exactInput(_params(abi.encodePacked(address(a), uint24(500), address(b)), 100e18));
    }

    function test_aV3PoolThatNeverAsksToBePaidRevertsTheSwap() public {
        MockV3Pool pool = _v3(500);
        pool.configure(10_000, false);
        a.mint(address(this), 100e18);
        a.approve(address(adapter), 100e18);
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.PartialFill.selector, 100e18, 0));
        adapter.exactInput(_params(abi.encodePacked(address(a), uint24(500), address(b)), 100e18));
    }

    function test_aV3HopPaysThePoolExactlyItsInput() public {
        _v3(3000);
        uint256 out = _swap(address(a), abi.encodePacked(address(a), uint24(3000), address(b)), 100e18, 1);
        assertEq(out, 50e18);
        _assertEmpty(address(a), address(b));
    }

    function test_callbacksFromAnyoneButTheExpectedPoolAreRefused() public {
        a.mint(address(adapter), 1e18);
        CallbackAttacker attacker = new CallbackAttacker();
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.UnexpectedCaller.selector, address(attacker)));
        attacker.v3(address(adapter), address(a), 1e18);
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.UnexpectedCaller.selector, address(this)));
        adapter.unlockCallback("");
        assertEq(a.balanceOf(address(adapter)), 1e18);
    }

    function test_refusesNativeCoinFromStrangers() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(adapter).call{value: 1 ether}("");
        assertFalse(ok);
    }

    function test_refusesMalformedPaths() public {
        a.mint(address(this), 1e18);
        a.approve(address(adapter), type(uint256).max);
        vm.expectRevert(SwapAdapter.InvalidPath.selector);
        adapter.exactInput(_params(abi.encodePacked(address(a), V2), 1e18));
        vm.expectRevert(SwapAdapter.InvalidPath.selector);
        adapter.exactInput(_params(abi.encodePacked(address(a), V2, address(b), uint8(1)), 1e18));
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.UnsupportedHop.selector, uint24(0x800001)));
        adapter.exactInput(_params(abi.encodePacked(address(a), uint24(0x800001), address(b)), 1e18));
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.UnsupportedHop.selector, uint24(0xB00000)));
        adapter.exactInput(_params(abi.encodePacked(address(a), uint24(0xB00000), address(b)), 1e18));
        // A v4 hop needs its 3-byte tick spacing before the next token.
        vm.expectRevert(SwapAdapter.InvalidPath.selector);
        adapter.exactInput(_params(abi.encodePacked(address(a), uint24(0x900BB8), address(b)), 1e18));
        vm.expectRevert(SwapAdapter.InvalidPath.selector);
        adapter.exactInput(_params(abi.encodePacked(address(a), V2, address(a)), 1e18));
    }

    function test_refusesAMissingPool() public {
        MockERC20 c = new MockERC20();
        a.mint(address(this), 1e18);
        a.approve(address(adapter), 1e18);
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.NoPool.selector, address(a), address(c), V2));
        adapter.exactInput(_params(abi.encodePacked(address(a), V2, address(c)), 1e18));
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.NoPool.selector, address(a), address(c), uint24(100)));
        adapter.exactInput(_params(abi.encodePacked(address(a), uint24(100), address(c)), 1e18));
    }

    function test_refusesValueAndItselfAsRecipient() public {
        bytes memory path = abi.encodePacked(address(a), V2, address(b));
        vm.deal(address(this), 1);
        vm.expectRevert(SwapAdapter.NativeValueNotAccepted.selector);
        adapter.exactInput{value: 1}(_params(path, 1));
        vm.expectRevert(SwapAdapter.RecipientIsAdapter.selector);
        adapter.exactInput(ISwapRouter02.ExactInputParams(path, address(adapter), 1, 1));
    }

    /// @dev A hostile input token calls back into the adapter mid-swap: the guard refuses the nested swap.
    function test_aTokenCannotReenterTheAdapter() public {
        ReentrantToken evil = new ReentrantToken();
        _pair(address(evil), address(b), 1_000_000e18, 1_000_000e18);
        evil.mint(address(this), 2e18);
        evil.approve(address(adapter), 2e18);
        bytes memory path = abi.encodePacked(address(evil), V2, address(b));
        evil.arm(address(adapter), abi.encodeCall(SwapAdapter.exactInput, (_params(path, 1e18))));
        vm.expectRevert(SwapAdapter.Reentrancy.selector);
        adapter.exactInput(_params(path, 1e18));
    }

    function test_onlyGovernanceUpgradesAndInitializationNeedsContracts() public {
        address next = address(new SwapAdapter());
        vm.expectRevert(abi.encodeWithSelector(GovernedUpgradeable.NotGovernance.selector, address(this)));
        UUPSUpgradeable(address(adapter)).upgradeToAndCall(next, "");

        SwapAdapter implementation = new SwapAdapter();
        bytes memory init = abi.encodeCall(
            SwapAdapter.initialize,
            (
                IUniswapV2Factory(makeAddr("no code")),
                IUniswapV3Factory(address(factory)),
                IPoolManager(address(factory)),
                IWETH9(address(weth)),
                address(governance)
            )
        );
        vm.expectRevert(SwapAdapter.InvalidAddress.selector);
        new ERC1967Proxy(address(implementation), init);
    }

    function test_storageNamespaceFollowsErc7201() public view {
        bytes32 base =
            keccak256(abi.encode(uint256(keccak256("moor.storage.SwapAdapter")) - 1)) & ~bytes32(uint256(0xff));
        assertEq(vm.load(address(adapter), base), bytes32(uint256(uint160(address(factory)))));
        assertEq(vm.load(address(adapter), bytes32(uint256(base) + 3)), bytes32(uint256(uint160(address(weth)))));
    }

    function _deploy(address v2, address v3, address v4) internal returns (SwapAdapter) {
        bytes memory init = abi.encodeCall(
            SwapAdapter.initialize,
            (IUniswapV2Factory(v2), IUniswapV3Factory(v3), IPoolManager(v4), IWETH9(address(weth)), address(governance))
        );
        return SwapAdapter(payable(address(new ERC1967Proxy(address(new SwapAdapter()), init))));
    }

    function _pair(address x, address y, uint256 amountX, uint256 amountY) internal returns (MockV2Pair pair) {
        pair = new MockV2Pair(x, y);
        MockERC20(x).mint(address(pair), amountX);
        MockERC20(y).mint(address(pair), amountY);
        pair.sync();
        factory.setPair(x, y, address(pair));
    }

    function _v3(uint24 fee) internal returns (MockV3Pool pool) {
        pool = new MockV3Pool(address(a), address(b));
        a.mint(address(pool), 1_000_000e18);
        b.mint(address(pool), 1_000_000e18);
        factory.setPool(address(a), address(b), fee, address(pool));
    }

    function _swap(address tokenIn, bytes memory path, uint256 amountIn, uint256 minOut) internal returns (uint256) {
        MockERC20(tokenIn).mint(address(this), amountIn);
        MockERC20(tokenIn).approve(address(adapter), amountIn);
        return adapter.exactInput(ISwapRouter02.ExactInputParams(path, address(this), amountIn, minOut));
    }

    function _params(bytes memory path, uint256 amountIn)
        internal
        view
        returns (ISwapRouter02.ExactInputParams memory)
    {
        return ISwapRouter02.ExactInputParams(path, address(this), amountIn, 1);
    }

    function _v2Out(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) internal pure returns (uint256) {
        return (amountIn * 997 * reserveOut) / (reserveIn * 1000 + amountIn * 997);
    }

    function _assertEmpty(address x, address y) internal view {
        assertEq(MockERC20(x).balanceOf(address(adapter)), 0);
        assertEq(MockERC20(y).balanceOf(address(adapter)), 0);
        assertEq(address(adapter).balance, 0);
    }
}
