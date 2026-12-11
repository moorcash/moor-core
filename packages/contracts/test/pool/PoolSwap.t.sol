// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IERC20Minimal} from "../../src/interfaces/IERC20Minimal.sol";
import {MerkleZeros} from "../../src/libraries/MerkleZeros.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {ReentrantToken} from "../mocks/MockTokens.sol";
import {PoolFixtureTest} from "./PoolFixtureTest.sol";

/// @notice Private Swap (ADR-0030 P5 to P9) with real proofs (UNSAFE test keys) against the mock SwapRouter02 and
///         WETH9: the proposal's section 6 contract cases. Every swap fixture was proved on the root after the first
///         eight fixtures, so each test submits those first.
contract PoolSwapTest is PoolFixtureTest {
    uint256 internal constant R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;

    function setUp() public override {
        super.setUp();
        _submitUpTo(SWAP_SETUP);
    }

    // ---------------------------------------------------------------- happy paths

    /// @dev USDC to DAI, one hop, relayed, at the reference rate: 299.400249 DAI for minOut 299, so a surplus note of
    ///      0.400249 DAI. The root after equals the TypeScript tree's, which checks the on-chain surplus commitment
    ///      against `noteCommitmentFromOwner` and its place right after the proof's five notes.
    function test_swapTokenToTokenWithSurplus() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        uint256 amountIn = uint256(-s.f.ext.extAmount);
        uint256 fee = s.f.ext.moorFee;
        assertEq(fee, 600_001);
        assertEq(amountIn + fee, 300_000_250);
        uint256 surplus = s.referenceAmountOut - s.data.minOut;
        assertEq(surplus, 0.400249e18);
        uint256 usdcBacked = usdcVault.backed();
        uint256 usdcFees = usdcVault.accruedFees();
        uint256 nativeBacked = nativeVault.backed();
        uint256 nativeFees = nativeVault.accruedFees();
        uint256 relayerBefore = relayer.balance;
        uint256 first = pool.nextLeafIndex();
        assertEq(first, s.f.firstLeafIndex);

        for (uint256 j; j < 3; ++j) {
            vm.expectEmit(address(pool));
            emit Pool.NullifierSpent(s.f.txn.nullifiers[j]);
        }
        vm.expectEmit(address(usdcVault));
        emit Vault.FeeAccrued(fee);
        vm.expectEmit(address(usdcVault));
        emit Vault.SwapSent(address(daiVault), amountIn);
        vm.expectEmit(address(daiVault));
        emit Vault.SwapCredited(s.referenceAmountOut);
        vm.expectEmit(address(pool));
        emit Pool.SwapExecuted(usdcAddress, daiAddress, amountIn, s.referenceAmountOut, s.data.minOut, fee);
        for (uint256 j; j < OUTPUTS; ++j) {
            vm.expectEmit(address(pool));
            emit Pool.NoteCommitted(first + j, s.f.txn.commitments[j], s.f.ciphertexts[j]);
        }
        vm.expectEmit(address(pool));
        emit Pool.SurplusNoteCommitted(
            first + OUTPUTS, s.surplusCommitment, surplus, pool.assetId(daiAddress), s.surplusCiphertext
        );
        _submitSwap(s);

        assertEq(pool.nextLeafIndex(), first + OUTPUTS + 1);
        assertEq(pool.currentRoot(), s.f.rootAfter);
        assertTrue(pool.isKnownRoot(s.f.rootAfter));
        for (uint256 j; j < 3; ++j) {
            assertTrue(pool.isSpent(s.f.txn.nullifiers[j]));
        }
        // Input vault: backed down by E, of which the swap fee is accrued here and amountIn went to the router.
        assertEq(usdcVault.backed(), usdcBacked - amountIn - fee);
        assertEq(usdcVault.accruedFees(), usdcFees + fee);
        // Output vault: backed up by the measured output, far above its per-deposit cap (ADR-0030 P7).
        assertEq(daiVault.backed(), s.referenceAmountOut);
        assertGt(s.referenceAmountOut, daiVault.depositCap());
        assertEq(dai.balanceOf(address(daiVault)), s.referenceAmountOut);
        // Fee lane: relayer fee and its 0.10% fee, from the native vault.
        assertEq(relayer.balance - relayerBefore, s.f.ext.relayerFee);
        assertEq(nativeVault.accruedFees() - nativeFees, s.f.ext.feeLaneMoorFee);
        assertEq(nativeBacked - nativeVault.backed(), s.f.ext.relayerFee + s.f.ext.feeLaneMoorFee);
        // One hop goes through exactInput (ADR-0030 P8) with the path's fee tier.
        assertEq(router.swapCount(), 1);
        assertEq(router.lastHops(), 1);
        assertEq(router.lastFees()[0], 100);
        assertEq(router.lastCaller(), address(usdcVault));
        assertEq(router.lastRecipient(), address(daiVault));
        _assertVaultsHold();
    }

    /// @dev The router pays exactly minOut: no surplus, so only the proof's five notes go into the tree and no
    ///      SurplusNoteCommitted is logged.
    function test_swapWithoutSurplusAddsNoSurplusNote() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        router.setRate(usdcAddress, daiAddress, s.data.minOut, uint256(-s.f.ext.extAmount));
        uint256 first = pool.nextLeafIndex();
        vm.recordLogs();
        _submitSwap(s);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 k; k < logs.length; ++k) {
            assertTrue(logs[k].topics[0] != Pool.SurplusNoteCommitted.selector);
        }
        assertEq(pool.nextLeafIndex(), first + OUTPUTS);
        assertEq(daiVault.backed(), s.data.minOut);
        _assertVaultsHold();
    }

    /// @dev Native coin in: the native vault wraps amountIn to WETH for the router and keeps no WETH; the 0.20% fee
    ///      accrues in native coin, and the fee lane still pays the relayer fee and its 0.10% fee (ADR-0030 P6, P9).
    function test_swapNativeInput() public {
        SwapFixture memory s = _loadSwap(SWAP_ETH_USDC);
        uint256 amountIn = uint256(-s.f.ext.extAmount);
        assertEq(amountIn + s.f.ext.moorFee, 0.2 ether);
        assertEq(s.f.ext.moorFee, 0.0004 ether);
        assertGt(s.f.ext.feeLaneMoorFee, 0);
        assertEq(s.f.ext.feeLaneMoorFee, pool.moorFee(s.f.ext.relayerFee + s.f.ext.feeLaneMoorFee));
        uint256 nativeBacked = nativeVault.backed();
        uint256 nativeFees = nativeVault.accruedFees();
        uint256 nativeBalance = address(nativeVault).balance;
        uint256 usdcBacked = usdcVault.backed();

        _submitSwap(s);

        uint256 leaving = amountIn + s.f.ext.relayerFee;
        assertEq(address(nativeVault).balance, nativeBalance - leaving);
        assertEq(
            nativeVault.backed(),
            nativeBacked - amountIn - s.f.ext.moorFee - s.f.ext.relayerFee - s.f.ext.feeLaneMoorFee
        );
        assertEq(nativeVault.accruedFees(), nativeFees + s.f.ext.moorFee + s.f.ext.feeLaneMoorFee);
        assertEq(usdcVault.backed(), usdcBacked + s.referenceAmountOut);
        assertEq(pool.currentRoot(), s.f.rootAfter);
        _assertVaultsHold();
    }

    /// @dev Native coin out: the router pays WETH to the native vault, which unwraps it within WETH9's 2,300 gas
    ///      stipend and credits the coin; the surplus note is in the native asset.
    function test_swapNativeOutput() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_ETH);
        uint256 nativeBacked = nativeVault.backed();
        uint256 nativeBalance = address(nativeVault).balance;
        uint256 first = pool.nextLeafIndex();
        vm.expectEmit(address(pool));
        emit Pool.SurplusNoteCommitted(
            first + OUTPUTS,
            s.surplusCommitment,
            s.referenceAmountOut - s.data.minOut,
            pool.feeAsset(),
            s.surplusCiphertext
        );
        _submitSwap(s);
        assertEq(s.referenceAmountOut, 0.0998 ether);
        assertEq(address(nativeVault).balance, nativeBalance + s.referenceAmountOut - s.f.ext.relayerFee);
        assertEq(
            nativeVault.backed(), nativeBacked + s.referenceAmountOut - s.f.ext.relayerFee - s.f.ext.feeLaneMoorFee
        );
        assertEq(weth.balanceOf(address(nativeVault)), 0);
        assertEq(pool.currentRoot(), s.f.rootAfter);
        _assertVaultsHold();
    }

    /// @dev Two hops through exactInput, submitted by the user: no relayer fee, so no fee-lane MOOR fee.
    function test_swapMultiHopSelfSubmitted() public {
        SwapFixture memory s = _loadSwap(SWAP_MULTI_HOP);
        assertEq(s.f.ext.relayerFee, 0);
        assertEq(s.f.ext.feeLaneMoorFee, 0);
        assertEq(s.data.path.length, 20 + 2 * 23);
        uint256 nativeFees = nativeVault.accruedFees();
        _submitSwap(s);
        assertEq(router.lastHops(), 2);
        assertEq(router.lastFees()[0], 500);
        assertEq(router.lastFees()[1], 3000);
        assertEq(nativeVault.accruedFees(), nativeFees);
        assertEq(pool.currentRoot(), s.f.rootAfter);
        _assertVaultsHold();
    }

    /// @dev The four swap fixtures, one after another, and the fixtures' SwapData hashes are what Solidity computes
    ///      from the same struct (the TypeScript encoder agrees with abi.encode).
    function test_allSwapsInOneSequence() public {
        for (uint256 i = SWAP_USDC_DAI; i <= SWAP_MULTI_HOP; ++i) {
            SwapFixture memory s = _loadSwap(i);
            assertEq(s.f.ext.swapDataHash, keccak256(abi.encode(s.data)), s.f.name);
            _submitSwap(s);
            _assertVaultsHold();
        }
        // 4 swaps of 5 proof notes plus a surplus note each.
        assertEq(pool.nextLeafIndex(), SWAP_SETUP * OUTPUTS + 4 * (OUTPUTS + 1));
    }

    // ---------------------------------------------------------------- the output below minOut and other failures

    /// @dev Below minOut the router reverts; a router that ignored the minimum is caught by the output vault. Either
    ///      way nothing is spent and the same proof goes through once the price is back.
    function test_outputBelowMinOutRevertsWholeSwap() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        uint256 amountIn = uint256(-s.f.ext.extAmount);
        router.setRate(usdcAddress, daiAddress, s.data.minOut - 1, amountIn);
        _expectSwapRevert(s, bytes("Too little received"));

        router.setIgnoreMinimum(true);
        _expectSwapRevert(
            s, abi.encodeWithSelector(Vault.InsufficientOutput.selector, s.data.minOut - 1, s.data.minOut)
        );
        for (uint256 j; j < 3; ++j) {
            assertFalse(pool.isSpent(s.f.txn.nullifiers[j]));
        }

        router.setRate(usdcAddress, daiAddress, 1e12, 1);
        _submitSwap(s);
    }

    function test_rejectsExpiredSwap() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        vm.warp(s.f.ext.deadline + 1);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.Expired.selector, s.f.ext.deadline));
    }

    /// @dev E = 300,000,250 sits on a half: 600,000.5 rounds up to 600,001.
    function test_rejectsSwapFeeOffByOneAroundTheHalf() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        assertEq(pool.swapFee(300_000_250), 600_001);
        assertEq(pool.swapFee(300_000_249), 600_000);
        // One less is consistent on its own (E one lower rounds down), but the proof bound the other E.
        s.f.ext.moorFee = 600_000;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidProof.selector));
        s.f.ext.moorFee = 600_002;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidSwapFee.selector, 600_001, 600_002));
        s.f.ext.moorFee = 0;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidSwapFee.selector, 598_800, 0));
    }

    function test_swapFeeRoundsToNearestHalfUp() public view {
        assertEq(pool.swapFee(0), 0);
        assertEq(pool.swapFee(249), 0);
        assertEq(pool.swapFee(250), 1);
        assertEq(pool.swapFee(749), 1);
        assertEq(pool.swapFee(750), 2);
        assertEq(pool.swapFee(1 ether), 0.002 ether);
    }

    function testFuzz_swapFeeIsNearestFifthOfAPercent(uint256 entered) public view {
        entered = bound(entered, 0, uint256(type(uint128).max) * 4);
        uint256 fee = pool.swapFee(entered);
        // |500 fee - E| <= 250, with an exact half going up.
        assertLe(fee * 500, entered + 250);
        assertGt(fee * 500 + 250, entered);
    }

    function test_rejectsPathNotFromTokenInOrNotToTokenOut() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        s.data.path = abi.encodePacked(daiAddress, uint24(100), daiAddress);
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.PathStartMismatch.selector, usdcAddress, daiAddress));

        s.data.path = abi.encodePacked(usdcAddress, uint24(100), wethAddress);
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.PathEndMismatch.selector, daiAddress, wethAddress));

        // The native coin is WETH on the router's side: a native-input path must start at WETH.
        SwapFixture memory n = _loadSwap(SWAP_ETH_USDC);
        n.data.path = abi.encodePacked(address(0), uint24(500), usdcAddress);
        _rebind(n);
        _expectSwapRevert(n, abi.encodeWithSelector(Pool.PathStartMismatch.selector, wethAddress, address(0)));

        s.data.path = abi.encodePacked(usdcAddress, uint24(100));
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidPath.selector));
        s.data.path = abi.encodePacked(usdcAddress, uint24(100), daiAddress, uint8(0));
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidPath.selector));
    }

    function test_rejectsTokenOutWithoutVaultOrSameToken() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        address stranger = makeAddr("token without a vault");
        s.data.tokenOut = stranger;
        s.data.path = abi.encodePacked(usdcAddress, uint24(100), stranger);
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.UnknownToken.selector, stranger));

        s = _loadSwap(SWAP_USDC_DAI);
        s.data.tokenOut = usdcAddress;
        s.data.path = abi.encodePacked(usdcAddress, uint24(100), usdcAddress);
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SameToken.selector));

        s = _loadSwap(SWAP_USDC_DAI);
        s.f.ext.token = makeAddr("input token without a vault");
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.UnknownToken.selector, s.f.ext.token));
    }

    /// @dev A relayer cannot change anything the swap data binds: without a new hash the Pool refuses it, and with
    ///      one the ExtData hash moves and the proof fails.
    function test_rejectsTamperedSwapData() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        s.data.minOut -= 1;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SwapDataMismatch.selector));
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidProof.selector));

        s = _loadSwap(SWAP_USDC_DAI);
        s.data.surplusP = 1;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SwapDataMismatch.selector));
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidProof.selector));

        s = _loadSwap(SWAP_MULTI_HOP);
        s.data.path = abi.encodePacked(usdcAddress, uint24(3000), wethAddress, uint24(3000), daiAddress);
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidProof.selector));

        s = _loadSwap(SWAP_USDC_DAI);
        s.surplusCiphertext = bytes("another ciphertext");
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.CiphertextMismatch.selector, OUTPUTS));
        s = _loadSwap(SWAP_USDC_DAI);
        s.f.ciphertexts[3] = bytes("another ciphertext");
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.CiphertextMismatch.selector, 3));
    }

    function test_rejectsSurplusPOutsideTheFieldAndZeroMinOut() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        s.data.surplusP = R;
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SurplusPOutOfField.selector));

        s = _loadSwap(SWAP_USDC_DAI);
        s.data.minOut = 0;
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.ZeroMinOut.selector));
    }

    function test_rejectsRecipientRefundValueOrNonNegativeAmount() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        s.f.ext.recipient = recipient;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.UnexpectedRecipient.selector));

        s = _loadSwap(SWAP_USDC_DAI);
        s.f.ext.refund = 1;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SwapRefundNotAllowed.selector));

        s = _loadSwap(SWAP_USDC_DAI);
        s.f.ext.extAmount = 0;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SwapAmountNotNegative.selector));
        s.f.ext.extAmount = 1;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SwapAmountNotNegative.selector));
        s.f.ext.extAmount = -int256(uint256(type(uint128).max)) - 1;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.AmountOutOfRange.selector));

        // `swap` is not payable: native value is refused before any check.
        s = _loadSwap(SWAP_ETH_USDC);
        vm.deal(s.f.sender, 1);
        vm.prank(s.f.sender);
        (bool ok,) = address(pool).call{value: 1}(
            abi.encodeCall(Pool.swap, (s.f.txn, s.f.ext, s.data, s.f.ciphertexts, s.surplusCiphertext))
        );
        assertFalse(ok);
    }

    /// @dev ADR-0030 P6: the fee-lane waiver of a native-coin withdrawal does not apply to a swap, also when the swap
    ///      spends the native coin.
    function test_rejectsNativeInputSwapWithZeroFeeLaneMoorFee() public {
        SwapFixture memory s = _loadSwap(SWAP_ETH_USDC);
        uint256 expected = s.f.ext.feeLaneMoorFee;
        assertGt(expected, 0);
        s.f.ext.feeLaneMoorFee = 0;
        _expectSwapRevert(
            s, abi.encodeWithSelector(Pool.InvalidFeeLaneMoorFee.selector, pool.moorFee(s.f.ext.relayerFee), 0)
        );
        s.f.ext.feeLaneMoorFee = expected + 1;
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.InvalidFeeLaneMoorFee.selector, expected, expected + 1));
    }

    /// @dev A swap proof is refused by `transact` (non-zero swapDataHash), and a P1 proof cannot pass as a swap. The
    ///      submitted case shows the ExtData binding (the swap's ExtData moves extDataHash); the direct verifier check
    ///      shows the swap-only public inputs alone already fail: a P1 proof with its own extDataHash but
    ///      publicAmountOut = minOut and publicAssetOut = assetId(tokenOut) is rejected.
    function test_rejectsReplayAcrossTransactAndSwap() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        vm.prank(s.f.sender);
        vm.expectRevert(abi.encodeWithSelector(Pool.UnexpectedSwapData.selector));
        pool.transact(s.f.txn, s.f.ext, s.f.ciphertexts);

        _redeployWithoutHistory();
        _submitUpTo(4);
        Fixture memory w = _load(RELAYED_USDC_WITHDRAWAL);
        SwapFixture memory replay = s;
        replay.f = w;
        replay.f.ext.recipient = address(0);
        replay.f.ext.refund = 0;
        uint256 amountIn = uint256(-w.ext.extAmount);
        replay.f.ext.moorFee = _swapFeeOnTop(amountIn);
        replay.f.ext.feeLaneMoorFee = _feeLaneFeeOnTop(w.ext.relayerFee);
        _rebind(replay);
        _expectSwapRevert(replay, abi.encodeWithSelector(Pool.InvalidProof.selector));

        uint256[PUBLIC_INPUTS] memory inputs = _inputs(w.publicSignals);
        assertTrue(verifier.verifyProof(w.txn.proof, inputs));
        inputs[11] = s.data.minOut;
        inputs[12] = pool.assetId(s.data.tokenOut);
        assertFalse(verifier.verifyProof(w.txn.proof, inputs));
    }

    /// @dev A surplus note is a note: a surplus above 2^128 - 1 could never be spent, so the swap reverts instead.
    ///      Provisional rule, not in ADR-0030.
    function test_rejectsSurplusAbove128Bits() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        uint256 amountIn = uint256(-s.f.ext.extAmount);
        uint256 amountOut = s.data.minOut + uint256(type(uint128).max) + 1;
        dai.mint(address(router), amountOut);
        router.setRate(usdcAddress, daiAddress, amountOut, amountIn);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SurplusOutOfRange.selector, uint256(type(uint128).max) + 1));
    }

    // ---------------------------------------------------------------- the router and the vaults

    /// @dev A router that takes less than amountIn does not block the swap: the rest stays in the input vault as
    ///      excess outside `backed`, the leftover allowance is reset, and the output is credited as measured.
    ///      Provisional, not ruled in ADR-0030.
    function test_routerThatTakesLessLeavesTheRestAsExcess() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        router.setPullShortBy(1);
        uint256 usdcBacked = usdcVault.backed();
        uint256 amountIn = uint256(-s.f.ext.extAmount);
        _submitSwap(s);
        assertEq(usdcVault.backed(), usdcBacked - amountIn - s.f.ext.moorFee);
        assertEq(usdc.balanceOf(address(usdcVault)), usdcVault.backed() + usdcVault.accruedFees() + 1);
        assertEq(daiVault.backed(), s.referenceAmountOut);
        assertEq(usdc.allowance(address(usdcVault), address(router)), 0);
        _assertVaultsHold();
    }

    /// @dev SwapRouter02 pays a WETH9 first hop from its own ETH when it holds at least amountIn, and then pulls
    ///      nothing. ETH parked in the router must not make a native-input swap revert: the swap goes through, the
    ///      native vault unwraps the WETH the router left and keeps it as native excess, with no WETH or allowance
    ///      left behind.
    function test_nativeInputSwapWhenRouterPaysWithItsOwnEth() public {
        SwapFixture memory s = _loadSwap(SWAP_ETH_USDC);
        uint256 amountIn = uint256(-s.f.ext.extAmount);
        vm.deal(address(router), amountIn);
        uint256 nativeBacked = nativeVault.backed();
        uint256 nativeBalance = address(nativeVault).balance;
        uint256 usdcBacked = usdcVault.backed();

        _submitSwap(s);

        assertEq(address(router).balance, 0);
        assertEq(address(nativeVault).balance, nativeBalance - s.f.ext.relayerFee);
        assertEq(
            nativeVault.backed(),
            nativeBacked - amountIn - s.f.ext.moorFee - s.f.ext.relayerFee - s.f.ext.feeLaneMoorFee
        );
        assertEq(address(nativeVault).balance, nativeVault.backed() + nativeVault.accruedFees() + amountIn);
        assertEq(usdcVault.backed(), usdcBacked + s.referenceAmountOut);
        assertEq(pool.currentRoot(), s.f.rootAfter);
        _assertVaultsHold();
    }

    /// @dev Provisional, not ruled in ADR-0030: the native coin and a vault of the wrapped native coin count as one
    ///      token (the router sees WETH on both sides), so a swap between them is refused, in either direction.
    function test_rejectsNativeAgainstWrappedNativeVault() public {
        address[] memory tokens = new address[](2);
        tokens[0] = usdcAddress;
        tokens[1] = wethAddress;
        uint256[] memory caps = new uint256[](2);
        caps[0] = USDC_CAP;
        caps[1] = NATIVE_CAP;
        pool =
            new Pool(verifier, NATIVE_CAP, tokens, caps, MAX_RELAYER_FEE, MAX_REFUND, _swapRouter(), _wrappedNative());
        assertTrue(address(pool.vaultOf(wethAddress)) != address(0));

        SwapFixture memory s = _loadSwap(SWAP_ETH_USDC);
        s.f.txn.root = MerkleZeros.EMPTY_ROOT;
        s.data.tokenOut = wethAddress;
        s.data.path = abi.encodePacked(wethAddress, uint24(500), wethAddress);
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SameToken.selector));

        s.f.ext.token = wethAddress;
        s.data.tokenOut = address(0);
        _rebind(s);
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.SameToken.selector));
    }

    /// @dev Re-entry from the router's call: the Pool is locked, the input vault is inside `swapOut` and the output
    ///      vault is held between `prepareSwapCredit` and `creditSwap`, so neither can be swept or paid mid-swap.
    function test_routerCallbackCannotReenter() public {
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        SwapFixture memory other = _loadSwap(SWAP_MULTI_HOP);
        router.setCallback(
            address(pool),
            abi.encodeCall(
                Pool.swap, (other.f.txn, other.f.ext, other.data, other.f.ciphertexts, other.surplusCiphertext)
            )
        );
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.Reentrancy.selector));

        Fixture memory deposit = _load(DEPOSIT_ETH);
        router.setCallback(
            address(pool), abi.encodeCall(Pool.transact, (deposit.txn, deposit.ext, deposit.ciphertexts))
        );
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.Reentrancy.selector));

        router.setCallback(address(daiVault), abi.encodeCall(Vault.sweepFees, ()));
        _expectSwapRevert(s, abi.encodeWithSelector(Vault.Reentrancy.selector));
        router.setCallback(address(usdcVault), abi.encodeCall(Vault.sweepFees, ()));
        _expectSwapRevert(s, abi.encodeWithSelector(Vault.Reentrancy.selector));

        router.setCallback(address(0), "");
        _submitSwap(s);
    }

    /// @dev A token that calls back into the Pool while the router pulls it is stopped by the Pool's guard.
    function test_tokenCallbackCannotReenter() public {
        _redeploy("MockTokens.sol:ReentrantToken", USDC_CAP, NATIVE_CAP);
        _submitUpTo(SWAP_SETUP);
        SwapFixture memory s = _loadSwap(SWAP_USDC_DAI);
        Fixture memory deposit = _load(DEPOSIT_ETH);
        ReentrantToken(usdcAddress)
            .arm(address(pool), abi.encodeCall(Pool.transact, (deposit.txn, deposit.ext, deposit.ciphertexts)));
        _expectSwapRevert(s, abi.encodeWithSelector(Pool.Reentrancy.selector));
    }

    function test_onlyThePoolCanSwapOrCredit() public {
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, address(this)));
        usdcVault.swapOut(1, abi.encodePacked(usdcAddress, uint24(100), daiAddress), 1, address(this));
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, address(this)));
        daiVault.prepareSwapCredit();
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, address(this)));
        daiVault.creditSwap(0);
        vm.prank(address(pool));
        vm.expectRevert(Vault.NoSwapPending.selector);
        daiVault.creditSwap(0);
    }

    // ---------------------------------------------------------------- gas

    function test_gas_swap() public {
        for (uint256 i = SWAP_USDC_DAI; i <= SWAP_MULTI_HOP; ++i) {
            SwapFixture memory s = _loadSwap(i);
            vm.prank(s.f.sender);
            uint256 before = gasleft();
            pool.swap(s.f.txn, s.f.ext, s.data, s.f.ciphertexts, s.surplusCiphertext);
            emit log_named_uint(string.concat("gas: swap execution, ", s.f.name), before - gasleft());
        }
        SwapFixture memory last = _loadSwap(SWAP_USDC_DAI);
        bytes memory data =
            abi.encodeCall(Pool.swap, (last.f.txn, last.f.ext, last.data, last.f.ciphertexts, last.surplusCiphertext));
        uint256 calldataGas;
        for (uint256 k; k < data.length; ++k) {
            calldataGas += data[k] == 0 ? 4 : 16;
        }
        emit log_named_uint("calldata bytes, relayed swap USDC to DAI", data.length);
        emit log_named_uint("calldata gas, relayed swap USDC to DAI", calldataGas);
    }

    // ---------------------------------------------------------------- helpers

    function _rebind(SwapFixture memory s) internal pure {
        s.f.ext.swapDataHash = keccak256(abi.encode(s.data));
    }

    /// @dev A fresh pool at the fixture address with no transactions, for a test that replays P1 fixtures.
    function _redeployWithoutHistory() internal {
        _redeploy("MockTokens.sol:MockERC20", USDC_CAP, NATIVE_CAP);
    }

    function _swapFeeOnTop(uint256 amountIn) internal view returns (uint256 fee) {
        while (true) {
            uint256 next = pool.swapFee(amountIn + fee);
            if (next == fee) return fee;
            fee = next;
        }
    }

    function _feeLaneFeeOnTop(uint256 paidOut) internal view returns (uint256 fee) {
        while (true) {
            uint256 next = pool.moorFee(paidOut + fee);
            if (next == fee) return fee;
            fee = next;
        }
    }

    /// @dev Every vault holds at least what it owes, holds no WETH, and has left no allowance on the router.
    function _assertVaultsHold() internal view {
        Vault[3] memory vaults = [usdcVault, daiVault, nativeVault];
        for (uint256 i; i < vaults.length; ++i) {
            Vault v = vaults[i];
            uint256 balance =
                v.token() == address(0) ? address(v).balance : IERC20Minimal(v.token()).balanceOf(address(v));
            assertGe(balance, v.backed() + v.accruedFees());
            assertEq(weth.balanceOf(address(v)), 0);
            assertEq(weth.allowance(address(v), address(router)), 0);
            if (v.token() != address(0)) {
                assertEq(IERC20Minimal(v.token()).allowance(address(v), address(router)), 0);
            }
        }
        assertEq(address(pool).balance, 0);
        assertEq(usdc.balanceOf(address(pool)), 0);
        assertEq(dai.balanceOf(address(pool)), 0);
    }
}
