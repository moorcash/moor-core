// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TwapQuote} from "../src/libraries/TwapQuote.sol";

contract TwapQuoteHarness {
    function sqrtRatioAtTick(int24 tick) external pure returns (uint160) {
        return TwapQuote.sqrtRatioAtTick(tick);
    }

    function mulDiv(uint256 a, uint256 b, uint256 d) external pure returns (uint256) {
        return TwapQuote.mulDiv(a, b, d);
    }

    function quoteAtTick(int24 tick, uint128 amount, address base, address quote) external pure returns (uint256) {
        return TwapQuote.quoteAtTick(tick, amount, base, quote);
    }
}

contract TwapQuoteTest is Test {
    TwapQuoteHarness internal h = new TwapQuoteHarness();

    /// @dev floor(sqrt(1.0001^tick) * 2^96), computed with 120 significant digits outside Solidity.
    function _vectors() internal pure returns (int24[66] memory ticks, uint256[66] memory exact) {
        ticks = [
            int24(-887272),
            int24(-887271),
            int24(-524288),
            int24(-524287),
            int24(-500000),
            int24(-262144),
            int24(-262143),
            int24(-193000),
            int24(-131072),
            int24(-100000),
            int24(-65536),
            int24(-65535),
            int24(-32768),
            int24(-16384),
            int24(-12345),
            int24(-8192),
            int24(-4096),
            int24(-2048),
            int24(-1024),
            int24(-1000),
            int24(-512),
            int24(-256),
            int24(-128),
            int24(-100),
            int24(-64),
            int24(-32),
            int24(-16),
            int24(-8),
            int24(-7),
            int24(-4),
            int24(-2),
            int24(-1),
            int24(0),
            int24(1),
            int24(2),
            int24(3),
            int24(4),
            int24(7),
            int24(8),
            int24(16),
            int24(32),
            int24(64),
            int24(100),
            int24(128),
            int24(256),
            int24(512),
            int24(1000),
            int24(1024),
            int24(2048),
            int24(4096),
            int24(8192),
            int24(12345),
            int24(16384),
            int24(32768),
            int24(65535),
            int24(65536),
            int24(100000),
            int24(131072),
            int24(193000),
            int24(262143),
            int24(262144),
            int24(500000),
            int24(524287),
            int24(524288),
            int24(887271),
            int24(887272)
        ];
        exact = [
            uint256(4295128738),
            uint256(4295343489),
            uint256(327099227039063106),
            uint256(327115581591561468),
            uint256(1101692437043807370),
            uint256(160982827401375763736068),
            uint256(160990876341527359070452),
            uint256(5106782559129848953281791),
            uint256(112935262922445818024280873),
            uint256(533968626430936354154228407),
            uint256(2991262837734375505310244436),
            uint256(2991412397137370619161096368),
            uint256(15394552875315951095595078917),
            uint256(34923947901690145425342545398),
            uint256(42739035517269358503607398647),
            uint256(52601903197458624361810746399),
            uint256(64556580881331167221767657719),
            uint256(71517125791179246722882903167),
            uint256(75273969370139069689486932537),
            uint256(75364347830767020784054125654),
            uint256(77225761753129597550065289036),
            uint256(78220554859095770638340573243),
            uint256(78722746600537056721934508529),
            uint256(78833030112140176575862854578),
            uint256(78975050245229982702767995059),
            uint256(79101505139923049997807806614),
            uint256(79164808496886665658930780291),
            uint256(79196479170490597288862688490),
            uint256(79200438895458472326222447579),
            uint256(79212319258289487113226433916),
            uint256(79220240490215316061937756560),
            uint256(79224201403219477170569942573),
            uint256(79228162514264337593543950336),
            uint256(79232123823359799118286999567),
            uint256(79236085330515764027303304731),
            uint256(79240047035742135098198828267),
            uint256(79244008939048815603706035061),
            uint256(79255895837549753882639819014),
            uint256(79259858533276714757314932305),
            uint256(79291567232598584799939703904),
            uint256(79355022692464371645785046466),
            uint256(79482085999252804386437311141),
            uint256(79625275426524748796330556127),
            uint256(79736823300114093921829183326),
            uint256(80248749790819932309965073892),
            uint256(81282483887344747381513967011),
            uint256(83290069058676223003182343269),
            uint256(83390072131320151908154831281),
            uint256(87770609709833776024991924138),
            uint256(97234110755111693312479820773),
            uint256(119332217159966728226237229890),
            uint256(146870458338965608271414022014),
            uint256(179736315981702064433883588727),
            uint256(407748233172238350107850275304),
            uint256(2098373912401228121358801911592),
            uint256(2098478828474011932436660412517),
            uint256(11755562826496067164730007768449),
            uint256(55581415166113811149459800483533),
            uint256(1229169572564735153712353661504388),
            uint256(38990419072385107768429658016728864),
            uint256(38992368544603139932233054999993551),
            uint256(5697689776495288729098254599936056708424),
            uint256(19189247130466284822469633862652052790146),
            uint256(19190206568837448476620805521939294697349),
            uint256(1461373636630004318672046398259762639463073250156),
            uint256(1461446703485210103244672773810124308346321380902)
        ];
    }

    function test_sqrtRatioMatchesAHighPrecisionReference() public view {
        (int24[66] memory ticks, uint256[66] memory exact) = _vectors();
        for (uint256 i; i < ticks.length; ++i) {
            uint256 got = h.sqrtRatioAtTick(ticks[i]);
            uint256 diff = got > exact[i] ? got - exact[i] : exact[i] - got;
            // Uniswap's approximation is within about 3e-11 relative at the extreme ticks; far tighter near zero.
            assertLe(diff, exact[i] / 1e10 + 1, "relative error");
        }
    }

    function test_sqrtRatioEndpointsAreUniswaps() public view {
        assertEq(h.sqrtRatioAtTick(0), 1 << 96);
        assertEq(h.sqrtRatioAtTick(-887272), 4295128739);
        assertEq(h.sqrtRatioAtTick(887272), 1461446703485210103287273052203988822378723970342);
    }

    function test_sqrtRatioRejectsTicksOutOfRange() public {
        vm.expectRevert(abi.encodeWithSelector(TwapQuote.TickOutOfRange.selector, int24(887273)));
        h.sqrtRatioAtTick(887273);
        vm.expectRevert(abi.encodeWithSelector(TwapQuote.TickOutOfRange.selector, int24(-887273)));
        h.sqrtRatioAtTick(-887273);
    }

    function testFuzz_sqrtRatioIsIncreasing(int24 tick) public view {
        tick = int24(bound(tick, -887272, 887271));
        assertLt(h.sqrtRatioAtTick(tick), h.sqrtRatioAtTick(tick + 1));
    }

    function testFuzz_mulDivMatchesPlainMathWithoutOverflow(uint128 a, uint128 b, uint256 d) public view {
        d = bound(d, 1, type(uint256).max);
        assertEq(h.mulDiv(a, b, d), uint256(a) * b / d);
    }

    function test_mulDivUsesTheFullProduct() public view {
        uint256 max = type(uint256).max;
        assertEq(h.mulDiv(max, max, max), max);
        assertEq(h.mulDiv(uint256(1) << 255, 2, 4), uint256(1) << 254);
        assertEq(h.mulDiv(max / 2, 4, 8), max / 4);
    }

    function test_mulDivRevertsOnOverflowAndZero() public {
        vm.expectRevert(TwapQuote.MulDivOverflow.selector);
        h.mulDiv(type(uint256).max, 2, 1);
        vm.expectRevert(TwapQuote.MulDivOverflow.selector);
        h.mulDiv(1, 1, 0);
    }

    function test_quoteAtTickZeroIsOneToOneEitherWay() public view {
        address lo = address(0x1000);
        address hi = address(0x2000);
        assertEq(h.quoteAtTick(0, 1e18, lo, hi), 1e18);
        assertEq(h.quoteAtTick(0, 1e18, hi, lo), 1e18);
    }

    function test_quoteAtTickFollowsThePriceDirection() public view {
        address lo = address(0x1000);
        address hi = address(0x2000);
        // tick 6932 is about price 2 (token1 per token0): 1 token0 buys about 2 token1, and the reverse halves.
        assertApproxEqRel(h.quoteAtTick(6932, 1e18, lo, hi), 2e18, 1e15);
        assertApproxEqRel(h.quoteAtTick(6932, 1e18, hi, lo), 0.5e18, 1e15);
    }
}

interface IUniswapV3PoolSlot0 {
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
}

/// @dev Against live Robinhood Chain state; runs only with MOOR_FORK_RPC set (it is not in CI).
contract TwapQuoteForkTest is Test {
    // Uniswap v3 WETH/USDG, 0.01% tier, on Robinhood Chain (checked 2026-12-15).
    address internal constant WETH_USDG = 0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;

    function test_matchesALiveUniswapPool() public {
        string memory rpc = vm.envOr("MOOR_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        TwapQuoteHarness h = new TwapQuoteHarness();
        (uint160 sqrtPrice, int24 tick,,,,,) = IUniswapV3PoolSlot0(WETH_USDG).slot0();
        assertLe(h.sqrtRatioAtTick(tick), sqrtPrice);
        assertGt(h.sqrtRatioAtTick(tick + 1), sqrtPrice);
        // One ETH in USDG (6 decimals) at the pool's tick: somewhere a real ETH price can be.
        uint256 usdg = h.quoteAtTick(tick, 1e18, WETH, USDG);
        assertGt(usdg, 100e6);
        assertLt(usdg, 100_000e6);
        emit log_named_uint("1 ETH in USDG at the live tick", usdg);
    }
}
