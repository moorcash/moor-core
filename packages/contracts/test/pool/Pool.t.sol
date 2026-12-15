// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {stdJson} from "forge-std/StdJson.sol";
import {Vm} from "forge-std/Vm.sol";
import {IJoinSplitVerifier} from "../../src/interfaces/IJoinSplitVerifier.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {MerkleZeros} from "../../src/libraries/MerkleZeros.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {VaultFactory} from "../../src/pool/VaultFactory.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {BlocklistToken, ReentrantToken} from "../mocks/MockTokens.sol";
import {ISanctionsOracle} from "../../src/interfaces/ISanctionsOracle.sol";
import {
    GasBurningSanctionsOracle,
    MockSanctionsOracle,
    RevertingSanctionsOracle,
    SilentSanctionsOracle
} from "../mocks/SanctionsMocks.sol";
import {PoolFixtureTest} from "./PoolFixtureTest.sol";

/// @notice The full P1 flow with real proofs (UNSAFE test keys) on a fresh Pool, and the checks that reject a
///         transaction before or at the proof.
contract PoolTest is PoolFixtureTest {
    using stdJson for string;

    address internal constant FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;

    // ---------------------------------------------------------------- deployment

    function test_deploymentMatchesTheFixtureDomainAndAssets() public view {
        assertEq(pool.domain(), json.readUint(".domain"));
        assertEq(pool.feeAsset(), json.readUint(".nativeAssetId"));
        assertEq(pool.assetId(address(0)), json.readUint(".nativeAssetId"));
        assertEq(pool.assetId(usdcAddress), json.readUint(".usdcAssetId"));
        assertEq(pool.deploymentChainId(), chainId);
        assertEq(address(pool.verifier()), address(verifier));
        assertEq(pool.currentRoot(), MerkleZeros.EMPTY_ROOT);
        assertTrue(pool.isKnownRoot(MerkleZeros.EMPTY_ROOT));
        assertEq(pool.nextLeafIndex(), 0);
        assertEq(usdcVault.MOOR_FEE_RECIPIENT(), FEE_RECIPIENT);
        assertEq(nativeVault.MOOR_FEE_RECIPIENT(), FEE_RECIPIENT);
    }

    function test_initializeWiresOneVaultPerAssetToThisPool() public view {
        assertEq(usdcVault.pool(), address(pool));
        assertEq(usdcVault.token(), usdcAddress);
        assertEq(usdcVault.depositCap(), USDC_CAP);
        assertEq(nativeVault.pool(), address(pool));
        assertEq(nativeVault.token(), address(0));
        assertEq(nativeVault.depositCap(), NATIVE_CAP);
        assertEq(address(pool.vaultOf(address(0))), address(nativeVault));
        assertEq(address(pool.vaultOf(address(0xdead))), address(0));
        address[] memory tokens = pool.tokens();
        assertEq(tokens.length, 2);
        assertEq(tokens[0], usdcAddress);
        assertEq(tokens[1], daiAddress);
        assertEq(address(pool.swapRouter()), address(router));
        assertEq(address(pool.wrappedNative()), address(weth));
        assertEq(address(usdcVault.swapRouter()), address(router));
        assertEq(address(nativeVault.wrappedNative()), address(weth));
    }

    function test_initializeRejectsBadConfiguration() public {
        address[] memory tokens = new address[](2);
        uint256[] memory caps = new uint256[](2);
        tokens[0] = usdcAddress;
        tokens[1] = usdcAddress;
        caps[0] = 1;
        caps[1] = 1;
        vm.expectRevert(abi.encodeWithSelector(Pool.DuplicateToken.selector, usdcAddress));
        _newPool(verifier, 1, tokens, caps, 1, 0, _swapRouter(), _wrappedNative(), NO_ORACLE);

        vm.expectRevert(Pool.LengthMismatch.selector);
        _newPool(verifier, 1, tokens, new uint256[](1), 1, 0, _swapRouter(), _wrappedNative(), NO_ORACLE);

        tokens[1] = makeAddr("no code");
        vm.expectRevert(abi.encodeWithSelector(Pool.InvalidToken.selector, tokens[1]));
        _newPool(verifier, 1, tokens, caps, 1, 0, _swapRouter(), _wrappedNative(), NO_ORACLE);

        vm.expectRevert(Pool.ZeroCap.selector);
        _newPool(verifier, 0, new address[](0), new uint256[](0), 1, 0, _swapRouter(), _wrappedNative(), NO_ORACLE);

        vm.expectRevert(Pool.InvalidVerifier.selector);
        _newPool(
            IJoinSplitVerifier(makeAddr("not a verifier")),
            1,
            new address[](0),
            new uint256[](0),
            1,
            0,
            _swapRouter(),
            _wrappedNative(),
            NO_ORACLE
        );

        vm.expectRevert(Pool.ZeroCap.selector);
        _newPool(verifier, 1, new address[](0), new uint256[](0), 0, 0, _swapRouter(), _wrappedNative(), NO_ORACLE);

        uint256 aboveMax = uint256(type(uint128).max) + 1;
        vm.expectRevert(Pool.AmountOutOfRange.selector);
        _newPool(
            verifier, 1, new address[](0), new uint256[](0), aboveMax, 0, _swapRouter(), _wrappedNative(), NO_ORACLE
        );
        vm.expectRevert(Pool.AmountOutOfRange.selector);
        _newPool(
            verifier, 1, new address[](0), new uint256[](0), 1, aboveMax, _swapRouter(), _wrappedNative(), NO_ORACLE
        );

        vm.expectRevert(Pool.InvalidSwapRouter.selector);
        _newPool(
            verifier,
            1,
            new address[](0),
            new uint256[](0),
            1,
            0,
            ISwapRouter02(makeAddr("no router")),
            _wrappedNative(),
            NO_ORACLE
        );
        vm.expectRevert(Pool.InvalidWrappedNative.selector);
        _newPool(
            verifier, 1, new address[](0), new uint256[](0), 1, 0, _swapRouter(), IWETH9(makeAddr("no weth")), NO_ORACLE
        );
    }

    function test_initializeFixesTheFeeLaneCaps() public view {
        assertEq(pool.maxRelayerFee(), MAX_RELAYER_FEE);
        assertEq(pool.maxRefund(), MAX_REFUND);
    }

    // ---------------------------------------------------------------- the flow

    function test_fullFlowWithRealProofs() public {
        uint256 relayerBefore = relayer.balance;
        for (uint256 i; i < FIXTURE_COUNT; ++i) {
            Fixture memory f = _load(i);
            assertTrue(pool.isKnownRoot(f.txn.root), f.name);
            assertEq(pool.nextLeafIndex(), f.firstLeafIndex, f.name);
            for (uint256 j; j < 3; ++j) {
                vm.expectEmit(address(pool));
                emit Pool.NullifierSpent(f.txn.nullifiers[j]);
            }
            for (uint256 j; j < OUTPUTS; ++j) {
                vm.expectEmit(address(pool));
                emit Pool.NoteCommitted(f.firstLeafIndex + j, f.txn.commitments[j], f.ciphertexts[j]);
            }
            _submit(f);
            assertEq(pool.currentRoot(), f.rootAfter, f.name);
            assertTrue(pool.isKnownRoot(f.rootAfter), f.name);
            for (uint256 j; j < 3; ++j) {
                assertTrue(pool.isSpent(f.txn.nullifiers[j]), f.name);
            }
            _assertBackingHolds();
        }
        assertEq(pool.nextLeafIndex(), 30);

        // USDC: 1,000 in; 99.900499 to the recipient; the 0.100001 MOOR fee (E = 100.0005, fee 100,000.5 -> 100,001)
        // stays in the vault as accrued fees, outside `backed`.
        assertEq(usdc.balanceOf(address(usdcVault)), 1_000e6 - 99_900_499);
        assertEq(usdcVault.backed(), 1_000e6 - 100_000_500);
        assertEq(usdcVault.accruedFees(), 100_001);
        assertEq(usdc.balanceOf(recipient), 99_900_499);
        assertEq(usdc.balanceOf(FEE_RECIPIENT), 0);
        assertEq(usdc.balanceOf(alice), 5_000e6 - 1_000e6);

        // ETH: 1 in. Relayer fees: 0.002 (send), 0.001 (USDC withdrawal), 0.001 (ETH withdrawal). Alice's withdrawal
        // 0.4995; the recipient's refunds 0.0005 + 0.0005 and ETH withdrawal 0.1998.
        uint256 relayerFees = 0.002 ether + 0.001 ether + 0.001 ether;
        uint256 recipientEth = 0.0005 ether + 0.0005 ether + 0.1998 ether;
        // MOOR fees in ETH: only the main lane of the two ETH withdrawals (0.0005 on E = 0.5, 0.0002 on E = 0.2); the
        // fee lane pays none (ADR-0033 F1).
        uint256 nativeFees = 0.0005 ether + 0.0002 ether;
        assertEq(relayer.balance - relayerBefore, relayerFees);
        assertEq(recipient.balance, recipientEth);
        assertEq(alice.balance, 5 ether - 1 ether + 0.4995 ether);
        assertEq(nativeVault.accruedFees(), nativeFees);
        assertEq(nativeVault.backed(), 1 ether - relayerFees - recipientEth - 0.4995 ether - nativeFees);
        assertEq(address(nativeVault).balance, 1 ether - relayerFees - recipientEth - 0.4995 ether);
        assertEq(FEE_RECIPIENT.balance, 0);
        assertEq(address(pool).balance, 0);
        assertEq(usdc.balanceOf(address(pool)), 0);
    }

    function test_everyPastRootStaysValid() public {
        _submitUpTo(3);
        // Transaction 3 was proved against the root after transaction 2; older roots are still accepted too.
        assertTrue(pool.isKnownRoot(MerkleZeros.EMPTY_ROOT));
        assertTrue(pool.isKnownRoot(_load(0).rootAfter));
        _submit(SELF_ETH_WITHDRAWAL);
        _submit(RELAYED_USDC_WITHDRAWAL);
        _submit(RELAYED_ETH_WITHDRAWAL);
    }

    function test_gas_transact() public {
        Fixture memory first = _load(DEPOSIT_USDC);
        uint256[PUBLIC_INPUTS] memory inputs = _inputs(first.publicSignals);
        uint256 start = gasleft();
        assertTrue(verifier.verifyProof(first.txn.proof, inputs));
        emit log_named_uint("gas: verifyProof alone (cold verifier)", start - gasleft());

        for (uint256 i; i < FIXTURE_COUNT; ++i) {
            Fixture memory f = _load(i);
            vm.prank(f.sender);
            uint256 before = gasleft();
            pool.transact{value: f.value}(f.txn, f.ext, f.ciphertexts);
            emit log_named_uint(string.concat("gas: transact execution, ", f.name), before - gasleft());
        }
        uint256 sweepStart = gasleft();
        usdcVault.sweepFees();
        emit log_named_uint("gas: sweepFees, USDC vault", sweepStart - gasleft());
        sweepStart = gasleft();
        nativeVault.sweepFees();
        emit log_named_uint("gas: sweepFees, native vault", sweepStart - gasleft());
        // A whole transaction also pays 21,000 and its calldata (EIP-2028: 4 per zero byte, 16 per other byte).
        Fixture memory last = _load(RELAYED_USDC_WITHDRAWAL);
        bytes memory data = abi.encodeCall(Pool.transact, (last.txn, last.ext, last.ciphertexts));
        uint256 calldataGas;
        for (uint256 k; k < data.length; ++k) {
            calldataGas += data[k] == 0 ? 4 : 16;
        }
        emit log_named_uint("calldata bytes, relayed USDC withdrawal", data.length);
        emit log_named_uint("calldata gas, relayed USDC withdrawal", calldataGas);
    }

    // ---------------------------------------------------------------- rejected before the proof

    /// @dev Deposit, send and withdrawal carry a zero swapDataHash; `transact` refuses any other value, so a swap's
    ///      proof can never be settled as a withdrawal (ADR-0030 P5).
    function test_transactRejectsNonZeroSwapDataHash() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ext.swapDataHash = bytes32(uint256(1));
        _expectRevert(f, abi.encodeWithSelector(Pool.UnexpectedSwapData.selector));
    }

    function test_rejectsUnknownRoot() public {
        _submitUpTo(2);
        Fixture memory f = _load(RELAYED_SEND);
        f.txn.root = 12345;
        _expectRevert(f, abi.encodeWithSelector(Pool.UnknownRoot.selector, 12345));
    }

    function test_rejectsDoubleSpend() public {
        _submitUpTo(3);
        Fixture memory f = _load(RELAYED_SEND);
        _expectRevert(f, abi.encodeWithSelector(Pool.NullifierAlreadySpent.selector, f.txn.nullifiers[0]));
    }

    function test_rejectsNonZeroRelayer() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ext.relayer = relayer;
        _expectRevert(f, abi.encodeWithSelector(Pool.RelayerMustBeZero.selector));
    }

    function test_rejectsAfterDeadline() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        vm.warp(f.ext.deadline + 1);
        _expectRevert(f, abi.encodeWithSelector(Pool.Expired.selector, f.ext.deadline));
    }

    function test_rejectsCiphertextThatDoesNotMatchItsHash() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ciphertexts[2] = bytes("swapped");
        _expectRevert(f, abi.encodeWithSelector(Pool.CiphertextMismatch.selector, 2));
    }

    function test_rejectsTokenWithZeroPublicAmount() public {
        _submitUpTo(2);
        Fixture memory f = _load(RELAYED_SEND);
        f.ext.token = usdcAddress;
        _expectRevert(f, abi.encodeWithSelector(Pool.TokenWithZeroAmount.selector));
    }

    function test_rejectsRecipientRefundOrFeeOnASend() public {
        _submitUpTo(2);
        Fixture memory f = _load(RELAYED_SEND);
        f.ext.recipient = recipient;
        _expectRevert(f, abi.encodeWithSelector(Pool.UnexpectedRecipient.selector));
        f = _load(RELAYED_SEND);
        f.ext.refund = 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.RefundWithoutWithdrawal.selector));
        f = _load(RELAYED_SEND);
        f.ext.moorFee = 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidMoorFee.selector, 0, 1));
        f = _load(RELAYED_SEND);
        f.value = 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.NativeValueMismatch.selector, 0, 1));
    }

    /// @dev A deposit may create a vault (ADR-0047), but never for an address that is not a token; a withdrawal never
    ///      creates one.
    function test_rejectsUnknownToken() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ext.token = makeAddr("unknown token");
        _expectRevert(f, abi.encodeWithSelector(VaultFactory.InvalidToken.selector, f.ext.token));
        _submitUpTo(RELAYED_USDC_WITHDRAWAL);
        f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.token = makeAddr("unknown token");
        _expectRevert(f, abi.encodeWithSelector(Pool.UnknownToken.selector, f.ext.token));
    }

    function test_rejectsDepositWithFeeOrRecipientOrWrongValue() public {
        _submit(DEPOSIT_USDC);
        Fixture memory f = _load(DEPOSIT_ETH);
        f.value = 1 ether - 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.NativeValueMismatch.selector, 1 ether, 1 ether - 1));
        f = _load(DEPOSIT_ETH);
        f.ext.token = usdcAddress;
        _expectRevert(f, abi.encodeWithSelector(Pool.NativeValueMismatch.selector, 0, 1 ether));
        f = _load(DEPOSIT_USDC);
        f.ext.moorFee = 1_000_000;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidMoorFee.selector, 0, 1_000_000));
        f = _load(DEPOSIT_USDC);
        f.ext.recipient = alice;
        _expectRevert(f, abi.encodeWithSelector(Pool.UnexpectedRecipient.selector));
    }

    function test_rejectsWithdrawalWithoutRecipientOrWithValue() public {
        _submitUpTo(4);
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.recipient = address(0);
        _expectRevert(f, abi.encodeWithSelector(Pool.MissingRecipient.selector));
        f = _load(RELAYED_USDC_WITHDRAWAL);
        f.value = 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.NativeValueMismatch.selector, 0, 1));
    }

    function test_rejectsAmountsAbove128Bits() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ext.extAmount = int256(uint256(type(uint128).max) + 1);
        _expectRevert(f, abi.encodeWithSelector(Pool.AmountOutOfRange.selector));
    }

    // ---------------------------------------------------------------- fee lane caps

    /// @dev The relayer fee now pays the MOOR fee, but stays capped as a sanity bound: it is meant for gas, and under
    ///      binding ANY it can go to the user's own fresh address. The cap is checked before the proof, on every kind
    ///      of transaction.
    function test_rejectsRelayerFeeAboveCap() public {
        _submitUpTo(2);
        Fixture memory f = _load(RELAYED_SEND);
        f.ext.relayerFee = MAX_RELAYER_FEE + 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.RelayerFeeAboveCap.selector, MAX_RELAYER_FEE, MAX_RELAYER_FEE + 1));
        f.ext.relayerFee = 1 ether;
        _expectRevert(f, abi.encodeWithSelector(Pool.RelayerFeeAboveCap.selector, MAX_RELAYER_FEE, 1 ether));
        f = _load(DEPOSIT_USDC);
        f.ext.relayerFee = uint256(type(uint128).max) + 1;
        _expectRevert(
            f, abi.encodeWithSelector(Pool.RelayerFeeAboveCap.selector, MAX_RELAYER_FEE, uint256(type(uint128).max) + 1)
        );
    }

    /// @dev The refund is capped per transaction at deployment (gas money for a fresh recipient), and checked before
    ///      the proof.
    function test_rejectsRefundAboveCap() public {
        _submitUpTo(4);
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.refund = MAX_REFUND + 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.RefundAboveCap.selector, MAX_REFUND, MAX_REFUND + 1));
        f.ext.refund = 1 ether;
        _expectRevert(f, abi.encodeWithSelector(Pool.RefundAboveCap.selector, MAX_REFUND, 1 ether));
    }

    /// @dev The caps are inclusive: a relayer fee or refund exactly at the cap passes the cap check and fails only on
    ///      the proof, which bound a smaller value.
    function test_feeLaneAtTheCapReachesTheProof() public {
        _submitUpTo(4);
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.relayerFee = MAX_RELAYER_FEE;
        f.ext.refund = MAX_REFUND;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
    }

    function testFuzz_feeLaneAboveTheCapsNeverReachesTheProof(uint256 relayerFee, uint256 refund) public {
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.relayerFee = bound(relayerFee, MAX_RELAYER_FEE + 1, type(uint256).max);
        _expectRevert(f, abi.encodeWithSelector(Pool.RelayerFeeAboveCap.selector, MAX_RELAYER_FEE, f.ext.relayerFee));
        f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.refund = bound(refund, MAX_REFUND + 1, type(uint256).max);
        _expectRevert(f, abi.encodeWithSelector(Pool.RefundAboveCap.selector, MAX_REFUND, f.ext.refund));
    }

    // ---------------------------------------------------------------- MOOR fee

    /// @dev The USDC withdrawal sits on a half (E = 100,000,500 gives 100,000.5): half up gives 100,001.
    function test_rejectsMoorFeeOffByOneOnTheHalfUpBoundary() public {
        _submitUpTo(4);
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        assertEq(f.ext.moorFee, 100_001);
        // Rounding the half down with the recipient amount unchanged reads as E = 100,000,499, whose fee is indeed
        // 100,000: consistent on its own, but the public amount moves by one unit and the proof rejects it.
        f.ext.moorFee = 100_000;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
        // A fee that matches no E: 99,000 gives E = 99,999,499 and a fee of 99,999.
        f.ext.moorFee = 99_000;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidMoorFee.selector, 99_999, 99_000));
        // Without any fee: E = |extAmount| = 99,900,499, whose fee is 99,900.499 -> 99,900.
        f.ext.moorFee = 0;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidMoorFee.selector, 99_900, 0));
        // Fee consistent with E but the recipient amount moved: the proof's public amount no longer matches.
        f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.extAmount -= 1000;
        f.ext.moorFee = 100_002;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
    }

    /// @dev For a native main lane E is still |extAmount| + moorFee: a relayer fee does not change the fee check
    ///      (ADR-0033), so the changed ExtData passes it and fails only on the proof, which bound no relayer fee.
    function test_nativeFeeBaseExcludesRelayerFeeAndRefund() public {
        _submitUpTo(3);
        Fixture memory f = _load(SELF_ETH_WITHDRAWAL);
        f.ext.relayerFee = MAX_RELAYER_FEE;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
    }

    function test_moorFeeRoundsToNearestHalfUp() public view {
        assertEq(pool.moorFee(0), 0);
        assertEq(pool.moorFee(499), 0);
        assertEq(pool.moorFee(500), 1);
        assertEq(pool.moorFee(1_000), 1);
        assertEq(pool.moorFee(1_499), 1);
        assertEq(pool.moorFee(1_500), 2);
        assertEq(pool.moorFee(100_000_500), 100_001);
        assertEq(pool.moorFee(100_000_499), 100_000);
        assertEq(pool.moorFee(1 ether), 0.001 ether);
    }

    function testFuzz_moorFeeIsNearestTenthOfAPercent(uint256 entered) public view {
        entered = bound(entered, 0, uint256(type(uint128).max) * 4);
        uint256 fee = pool.moorFee(entered);
        // |1000 fee - E| <= 500, with an exact half going up.
        assertLe(fee * 1000, entered + 500);
        assertGt(fee * 1000 + 500, entered);
    }

    // ---------------------------------------------------------------- fee lane, no MOOR fee (ADR-0033)

    /// @dev A relayed send to a MOOR address moves no token out of the pool and pays no MOOR fee on the relayer fee
    ///      (ADR-0033 F1, F2): the native vault pays out exactly the relayer fee.
    function test_relayedSendToMoorAddressPaysNoMoorFee() public {
        _submitUpTo(2);
        Fixture memory f = _load(RELAYED_SEND);
        assertEq(f.ext.relayerFee, 0.002 ether);
        uint256 usdcBefore = usdc.balanceOf(address(usdcVault));
        uint256 nativeBacked = nativeVault.backed();
        uint256 relayerBefore = relayer.balance;

        _submit(f);

        assertEq(nativeVault.accruedFees(), 0);
        assertEq(nativeVault.backed(), nativeBacked - f.ext.relayerFee);
        assertEq(relayer.balance - relayerBefore, f.ext.relayerFee);
        assertEq(usdcVault.accruedFees(), 0);
        assertEq(usdc.balanceOf(address(usdcVault)), usdcBefore);
        assertEq(usdcVault.backed(), usdcBefore);
    }

    /// @dev A native-coin withdrawal pays 0.10% on E = |extAmount| + moorFee only (0.2 ETH here, fee 0.0002 ETH); the
    ///      relayer fee and refund come from the fee lane with no MOOR fee (ADR-0033, the native-coin reading).
    function test_nativeWithdrawalChargesOnlyTheAmountEntered() public {
        _submitUpTo(5);
        Fixture memory f = _load(RELAYED_ETH_WITHDRAWAL);
        uint256 entered = uint256(-f.ext.extAmount) + f.ext.moorFee;
        assertEq(entered, 0.2 ether);
        assertEq(f.ext.moorFee, pool.moorFee(entered));

        // The old rule, with the relayer fee and refund inside E, gives a different fee and is refused.
        uint256 oldFee = pool.moorFee(entered + f.ext.relayerFee + f.ext.refund);
        assertTrue(oldFee != f.ext.moorFee);
        Fixture memory old = _load(RELAYED_ETH_WITHDRAWAL);
        old.ext.moorFee = oldFee;
        _expectRevert(
            old,
            abi.encodeWithSelector(
                Pool.InvalidMoorFee.selector, pool.moorFee(uint256(-old.ext.extAmount) + oldFee), oldFee
            )
        );

        uint256 feesBefore = nativeVault.accruedFees();
        uint256 relayerBefore = relayer.balance;
        uint256 recipientBefore = recipient.balance;
        _submit(RELAYED_ETH_WITHDRAWAL);
        assertEq(nativeVault.accruedFees() - feesBefore, 0.0002 ether);
        assertEq(relayer.balance - relayerBefore, 0.001 ether);
        assertEq(recipient.balance - recipientBefore, 0.1998 ether + 0.0005 ether);
    }

    /// @dev A relayed deposit pays its relayer fee from the fee lane with no MOOR fee; the fixture's proof bound a
    ///      zero relayer fee, so a changed one reaches the proof and fails there.
    function test_relayedDepositReachesTheProofWithNoFeeLaneFee() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ext.relayerFee = 0.001 ether;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
    }

    function test_rejectsMoorFeeAbove128Bits() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ext.moorFee = type(uint256).max;
        _expectRevert(f, abi.encodeWithSelector(Pool.AmountOutOfRange.selector));
    }

    // ---------------------------------------------------------------- sanctions oracle on deposits (ADR-0037)

    function test_refusesADepositFromAListedSender() public {
        MockSanctionsOracle oracle = MockSanctionsOracle(_poolWithOracle(0));
        Fixture memory f = _load(DEPOSIT_USDC);
        oracle.setListed(f.sender, true);
        _expectRevert(f, abi.encodeWithSelector(Pool.SanctionedDepositor.selector, f.sender));
        oracle.setListed(f.sender, false);
        _submit(f);
    }

    /// @dev Only the deposit path reads the oracle: with every address listed after the deposits, sends and
    ///      withdrawals, the relayer and recipient included, still go through.
    function test_withdrawalsAndSendsNeverReadTheOracle() public {
        MockSanctionsOracle oracle = MockSanctionsOracle(_poolWithOracle(0));
        _submit(DEPOSIT_USDC);
        _submit(DEPOSIT_ETH);
        oracle.setListEveryone(true);
        for (uint256 i = 2; i < FIXTURE_COUNT; ++i) {
            _submit(i);
        }
        _expectRevert(_load(DEPOSIT_USDC_SPLIT), abi.encodeWithSelector(Pool.SanctionedDepositor.selector, alice));
    }

    /// @dev Fails open: an oracle that reverts, answers nothing or burns its gas lets the deposit through.
    function test_aBrokenOracleNeverStopsADeposit() public {
        for (uint8 kind = 1; kind <= 3; ++kind) {
            _poolWithOracle(kind);
            _submit(DEPOSIT_USDC);
            assertEq(pool.nextLeafIndex(), OUTPUTS);
        }
    }

    function test_aPoolWithNoOracleChecksNothing() public {
        assertEq(address(pool.sanctionsOracle()), address(0));
        _submitUpTo(FIXTURE_COUNT);
    }

    function test_initializeRefusesAnOracleWithNoCode() public {
        address[] memory tokens = new address[](0);
        vm.expectRevert(Pool.InvalidSanctionsOracle.selector);
        _newPool(
            verifier,
            1,
            tokens,
            new uint256[](0),
            1,
            0,
            _swapRouter(),
            _wrappedNative(),
            ISanctionsOracle(makeAddr("not an oracle"))
        );
    }

    /// @dev A fresh pool at the fixture address whose sanctions oracle is a mock (0), or one that reverts (1),
    ///      answers nothing (2) or burns its gas (3). The oracle is deployed after the state reset, so it survives it.
    function _poolWithOracle(uint8 kind) internal returns (address oracle) {
        vm.revertToState(beforeDeployment);
        beforeDeployment = vm.snapshotState();
        if (kind == 0) oracle = address(new MockSanctionsOracle());
        else if (kind == 1) oracle = address(new RevertingSanctionsOracle());
        else if (kind == 2) oracle = address(new SilentSanctionsOracle());
        else oracle = address(new GasBurningSanctionsOracle());
        sanctionsOracle = ISanctionsOracle(oracle);
        _deployToken("MockTokens.sol:MockERC20");
        _deploySwapSide();
        _deployPool(poolAddress, USDC_CAP, NATIVE_CAP);
        _fundAlice();
    }

    // ---------------------------------------------------------------- association root (ADR-0034)

    /// @dev The USDC withdrawal proved its labels against an association set: the Pool passes the root to the verifier
    ///      and logs it, and checks nothing else about it.
    function test_logsTheAssociationRootAProofUsed() public {
        _submitUpTo(4);
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        assertTrue(f.txn.assocRoot != 0);
        vm.expectEmit(address(pool));
        emit Pool.AssociationRoot(f.txn.assocRoot);
        _submit(f);
    }

    function test_proofsWithoutASetLogNoAssociationRoot() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        assertEq(f.txn.assocRoot, 0);
        vm.recordLogs();
        _submit(f);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != Pool.AssociationRoot.selector);
        }
    }

    /// @dev The root is a public input: another root, or 0 in place of the proved one, fails the proof.
    function test_associationRootIsBoundByTheProof() public {
        _submitUpTo(4);
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        f.txn.assocRoot += 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
        f.txn.assocRoot = 0;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
        f = _load(DEPOSIT_USDC);
        f.txn.assocRoot = 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
    }

    function test_rejectsAssociationRootOutsideTheField() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.txn.assocRoot = pool.FIELD_SIZE();
        _expectRevert(f, abi.encodeWithSelector(Pool.AssocRootOutOfField.selector));
    }

    // ---------------------------------------------------------------- accrued fees and the sweep

    function test_sweepIsPermissionlessAndPaysOnlyTheFeeRecipient() public {
        _submitUpTo(FIXTURE_COUNT);
        uint256 usdcFees = usdcVault.accruedFees();
        uint256 nativeFees = nativeVault.accruedFees();
        uint256 usdcBacked = usdcVault.backed();
        uint256 nativeBacked = nativeVault.backed();
        address anyone = makeAddr("anyone");

        vm.expectEmit(address(usdcVault));
        emit Vault.FeesSwept(FEE_RECIPIENT, usdcFees);
        vm.prank(anyone);
        assertEq(usdcVault.sweepFees(), usdcFees);
        vm.prank(anyone);
        assertEq(nativeVault.sweepFees(), nativeFees);

        assertEq(usdc.balanceOf(FEE_RECIPIENT), 100_001);
        assertEq(FEE_RECIPIENT.balance, nativeFees);
        assertEq(usdc.balanceOf(anyone), 0);
        assertEq(anyone.balance, 0);
        assertEq(usdcVault.accruedFees(), 0);
        assertEq(nativeVault.accruedFees(), 0);
        assertEq(usdcVault.backed(), usdcBacked);
        assertEq(nativeVault.backed(), nativeBacked);
        _assertBackingHolds();

        // Nothing left: a second sweep sends nothing.
        assertEq(usdcVault.sweepFees(), 0);
        assertEq(usdc.balanceOf(FEE_RECIPIENT), 100_001);
    }

    /// @dev An issuer freeze of the fee recipient stops only the sweep of that token: withdrawals pay no fee out, so
    ///      they keep working and their fees keep accruing.
    function test_frozenFeeRecipientDoesNotBlockWithdrawals() public {
        _redeploy("MockTokens.sol:BlocklistToken", USDC_CAP, NATIVE_CAP);
        BlocklistToken(usdcAddress).setBlocked(FEE_RECIPIENT, true);
        _submitUpTo(FIXTURE_COUNT);
        assertEq(usdc.balanceOf(recipient), 99_900_499);
        assertEq(usdcVault.accruedFees(), 100_001);

        vm.expectRevert(abi.encodeWithSelector(BlocklistToken.Blocked.selector, FEE_RECIPIENT));
        usdcVault.sweepFees();
        assertEq(usdcVault.accruedFees(), 100_001);
        nativeVault.sweepFees();
        _assertBackingHolds();

        BlocklistToken(usdcAddress).setBlocked(FEE_RECIPIENT, false);
        usdcVault.sweepFees();
        assertEq(usdc.balanceOf(FEE_RECIPIENT), 100_001);
    }

    /// @dev Accrued fees are not user funds: a payout can take all of `backed` and not one unit of the fees.
    function test_accruedFeesNeverPayUsers() public {
        _submitUpTo(FIXTURE_COUNT);
        uint256 backed = usdcVault.backed();
        assertGt(usdcVault.accruedFees(), 0);
        vm.startPrank(address(pool));
        vm.expectRevert(abi.encodeWithSelector(Vault.BackingExceeded.selector, backed + 1, backed));
        usdcVault.pay(alice, backed + 1);
        usdcVault.pay(alice, backed);
        vm.stopPrank();
        assertEq(usdcVault.backed(), 0);
        assertEq(usdc.balanceOf(address(usdcVault)), 100_001);
        assertEq(usdcVault.sweepFees(), 100_001);
        assertEq(usdc.balanceOf(address(usdcVault)), 0);
    }

    // ---------------------------------------------------------------- rejected by the proof

    function test_rejectsTamperedExtData() public {
        _assertAccepted(DEPOSIT_USDC, 0);
        _assertAccepted(RELAYED_USDC_WITHDRAWAL, 4);
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ext.deadline -= 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
        _submitUpTo(4);
        f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.recipient = makeAddr("thief");
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
        f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.refund += 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
    }

    function test_rejectsTamperedNullifierOrCommitment() public {
        _assertAccepted(DEPOSIT_USDC, 0);
        Fixture memory f;
        for (uint256 j; j < OUTPUTS; ++j) {
            f = _load(DEPOSIT_USDC);
            f.txn.commitments[j] += 1;
            _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
        }
        f = _load(DEPOSIT_USDC);
        f.txn.nullifiers[2] += 1;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
    }

    /// @dev The same proof on a pool at another address (another D) fails, and so does one on another chain.
    function test_rejectsProofForAnotherDomain() public {
        _assertAccepted(DEPOSIT_USDC, 0);
        _deployPool(makeAddr("other pool"), USDC_CAP, NATIVE_CAP);
        _fundAlice();
        _expectRevert(_load(DEPOSIT_USDC), abi.encodeWithSelector(Pool.InvalidProof.selector));

        vm.chainId(chainId + 1);
        _deployPool(makeAddr("pool on another chain"), USDC_CAP, NATIVE_CAP);
        _fundAlice();
        _expectRevert(_load(DEPOSIT_USDC), abi.encodeWithSelector(Pool.InvalidProof.selector));
    }

    /// @dev Every one of the 19 public inputs is bound by the proof: changing any one, the fee-lane MOOR fee, the
    ///      native asset id (feeAsset) and the domain included, makes the verifier reject.
    function test_verifierRejectsAnyChangedPublicInput() public view {
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        uint256[PUBLIC_INPUTS] memory inputs = _inputs(f.publicSignals);
        assertTrue(verifier.verifyProof(f.txn.proof, inputs));
        for (uint256 j; j < PUBLIC_INPUTS; ++j) {
            uint256 original = inputs[j];
            inputs[j] = original == 0 ? 1 : original - 1;
            assertFalse(verifier.verifyProof(f.txn.proof, inputs), vm.toString(j));
            inputs[j] = original;
        }
        // A value and the same value plus r are two encodings of one input; only the canonical one is accepted.
        inputs[9] += pool.FIELD_SIZE();
        assertFalse(verifier.verifyProof(f.txn.proof, inputs));
    }

    function test_poolBuildsExactlyTheProvedPublicInputs() public {
        _submitUpTo(4);
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        // A wrong feeAsset or domain cannot be supplied by a caller; check the pool's own values are the proved ones.
        for (uint256 j; j < OUTPUTS; ++j) {
            assertEq(f.publicSignals[4 + j], f.txn.commitments[j]);
        }
        assertEq(f.publicSignals[9], pool.FIELD_SIZE() - 100_000_500);
        assertEq(f.publicSignals[10], pool.assetId(usdcAddress));
        // Outside a swap publicAmountOut and publicAssetOut are zero.
        assertEq(f.publicSignals[11], 0);
        assertEq(f.publicSignals[12], 0);
        assertEq(f.publicSignals[13], f.ext.relayerFee);
        assertEq(f.publicSignals[14], f.ext.refund);
        assertEq(f.publicSignals[15], pool.feeAsset());
        assertEq(f.publicSignals[16], uint256(keccak256(abi.encode(f.ext))) % pool.FIELD_SIZE());
        assertEq(f.publicSignals[17], pool.domain());
        assertEq(f.publicSignals[18], f.txn.assocRoot);
        // Outside a swap the surplus P is zero.
        assertEq(f.publicSignals[19], 0);
    }

    function test_verifierRejectsMalformedProofs() public view {
        Fixture memory f = _load(DEPOSIT_USDC);
        uint256[PUBLIC_INPUTS] memory inputs = _inputs(f.publicSignals);
        bytes memory proof = f.txn.proof;
        // Wrong length.
        assertFalse(verifier.verifyProof(bytes.concat(proof, hex"00"), inputs));
        // A.y not canonical: replace it with p.
        bytes memory bad = bytes.concat(proof);
        _write(bad, 64, 0x000000000000000000000000000000001a0111ea397fe69a4b1ba7b6434bacd7);
        _write(bad, 96, 0x64774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab);
        assertFalse(verifier.verifyProof(bad, inputs));
        // B off the curve (one byte of x.c1 flipped): the pairing precompile fails.
        bad = bytes.concat(proof);
        bad[250] = bytes1(uint8(bad[250]) ^ 1);
        assertFalse(verifier.verifyProof(bad, inputs));
        // C with non-zero padding: the precompile rejects the encoding.
        bad = bytes.concat(proof);
        bad[384] = 0x01;
        assertFalse(verifier.verifyProof(bad, inputs));
        // A and C swapped: valid points, wrong proof.
        bad = bytes.concat(proof);
        for (uint256 k; k < 128; ++k) {
            (bad[k], bad[384 + k]) = (bad[384 + k], bad[k]);
        }
        assertFalse(verifier.verifyProof(bad, inputs));
        assertTrue(verifier.verifyProof(proof, inputs));
    }

    function _write(bytes memory data, uint256 offset, uint256 word) private pure {
        assembly ("memory-safe") {
            mstore(add(add(data, 0x20), offset), word)
        }
    }

    // ---------------------------------------------------------------- vaults, caps, freezes, re-entry

    /// @dev Pools at the fixture address with lower caps: the real proof verifies and the vault's cap rejects.
    function test_rejectsDepositAboveCap() public {
        _redeploy("MockTokens.sol:MockERC20", 999e6, NATIVE_CAP);
        _expectRevert(_load(DEPOSIT_USDC), abi.encodeWithSelector(Vault.DepositAboveCap.selector, 1_000e6, 999e6));
        _redeploy("MockTokens.sol:MockERC20", USDC_CAP, 1 ether - 1);
        _submit(DEPOSIT_USDC);
        _expectRevert(_load(DEPOSIT_ETH), abi.encodeWithSelector(Vault.DepositAboveCap.selector, 1 ether, 1 ether - 1));
    }

    function test_vaultsOnlyObeyTheirPool() public {
        _submitUpTo(2);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, address(this)));
        usdcVault.pay(address(this), 1);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, address(this)));
        nativeVault.pay(address(this), 1);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, address(this)));
        nativeVault.accrueFee(1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, alice));
        usdcVault.depositToken(alice, 1);
    }

    /// @dev An issuer freeze of the USDC vault stops only what touches it: the relayed private send (native vault
    ///      only) and the ETH withdrawal still go through; the USDC withdrawal does not.
    function test_frozenTokenVaultDoesNotBlockNativeOrPrivateSends() public {
        _redeploy("MockTokens.sol:BlocklistToken", USDC_CAP, NATIVE_CAP);
        _submitUpTo(2);
        BlocklistToken(usdcAddress).setBlocked(address(usdcVault), true);

        uint256 relayerBefore = relayer.balance;
        _submit(RELAYED_SEND);
        assertEq(relayer.balance - relayerBefore, 0.002 ether);
        assertEq(nativeVault.accruedFees(), 0);
        _submit(SELF_ETH_WITHDRAWAL);
        _expectRevert(
            _load(RELAYED_USDC_WITHDRAWAL), abi.encodeWithSelector(BlocklistToken.Blocked.selector, address(usdcVault))
        );

        BlocklistToken(usdcAddress).setBlocked(address(usdcVault), false);
        _submit(RELAYED_USDC_WITHDRAWAL);
    }

    function test_maliciousTokenCannotReenter() public {
        _redeploy("MockTokens.sol:ReentrantToken", USDC_CAP, NATIVE_CAP);
        Fixture memory inner = _load(DEPOSIT_ETH);
        ReentrantToken(usdcAddress)
            .arm(address(pool), abi.encodeCall(Pool.transact, (inner.txn, inner.ext, inner.ciphertexts)));
        _expectRevert(_load(DEPOSIT_USDC), abi.encodeWithSelector(Pool.Reentrancy.selector));
        assertEq(pool.nextLeafIndex(), 0);
    }

    /// @dev The untampered fixture `i`, after the `before` fixtures ahead of it, is accepted; the state is rolled
    ///      back, so a rejection test that follows shows its tampering alone made the difference.
    function _assertAccepted(uint256 i, uint256 before) internal {
        uint256 snapshot = vm.snapshotState();
        _submitUpTo(before);
        _submit(i);
        vm.revertToState(snapshot);
    }

    function _assertBackingHolds() internal view {
        assertEq(usdc.balanceOf(address(usdcVault)), usdcVault.backed() + usdcVault.accruedFees());
        assertEq(address(nativeVault).balance, nativeVault.backed() + nativeVault.accruedFees());
    }
}
