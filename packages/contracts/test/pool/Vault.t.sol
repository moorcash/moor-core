// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {Proxies} from "../helpers/Proxies.sol";
import {MockSwapRouter02, MockWETH9} from "../mocks/PrivateSwapMocks.sol";
import {BlocklistToken, FeeOnTransferToken, MockERC20, ShrinkableToken} from "../mocks/MockTokens.sol";

contract RejectsNative {}

/// @notice The vault on its own; this test contract deploys the vaults, so it is their pool.
contract VaultTest is Test, Proxies {
    uint256 internal constant CAP = 1_000e6;

    MockERC20 internal token;
    Vault internal tokenVault;
    Vault internal nativeVault;
    address internal user = makeAddr("user");
    ISwapRouter02 internal router;
    IWETH9 internal weth;

    function setUp() public {
        router = ISwapRouter02(address(new MockSwapRouter02()));
        weth = IWETH9(address(new MockWETH9()));
        token = new MockERC20();
        tokenVault = _newVault(address(token), CAP, router, weth);
        nativeVault = _newVault(address(0), 1 ether, router, weth);
        token.mint(user, 10_000e6);
        vm.prank(user);
        token.approve(address(tokenVault), type(uint256).max);
    }

    function test_initializeFixesPoolTokenAndCap() public view {
        assertEq(tokenVault.pool(), address(this));
        assertEq(tokenVault.token(), address(token));
        assertEq(tokenVault.depositCap(), CAP);
        assertEq(nativeVault.token(), address(0));
    }

    function test_onlyThePoolMovesFunds() public {
        tokenVault.depositToken(user, 100e6);
        address stranger = makeAddr("stranger");
        vm.startPrank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, stranger));
        tokenVault.pay(stranger, 1);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, stranger));
        tokenVault.depositToken(user, 1);
        vm.deal(stranger, 1 ether);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, stranger));
        nativeVault.depositNative{value: 1}(stranger);
        vm.stopPrank();
        assertEq(token.balanceOf(address(tokenVault)), 100e6);
    }

    function test_depositCapIsPerDeposit() public {
        tokenVault.depositToken(user, CAP);
        tokenVault.depositToken(user, CAP);
        vm.expectRevert(abi.encodeWithSelector(Vault.DepositAboveCap.selector, CAP + 1, CAP));
        tokenVault.depositToken(user, CAP + 1);
        vm.expectRevert(abi.encodeWithSelector(Vault.DepositAboveCap.selector, 1 ether + 1, 1 ether));
        nativeVault.depositNative{value: 1 ether + 1}(user);
        assertEq(tokenVault.backed(), 2 * CAP);
    }

    function test_rejectsZeroAndWrongKind() public {
        vm.expectRevert(Vault.ZeroAmount.selector);
        tokenVault.depositToken(user, 0);
        vm.expectRevert(Vault.ZeroAmount.selector);
        nativeVault.depositNative{value: 0}(user);
        vm.expectRevert(Vault.WrongAssetKind.selector);
        nativeVault.depositToken(user, 1);
        vm.expectRevert(Vault.WrongAssetKind.selector);
        tokenVault.depositNative{value: 1}(user);
        vm.expectRevert(Vault.ZeroAmount.selector);
        tokenVault.pay(user, 0);
    }

    function test_payoutsCannotExceedBacking() public {
        tokenVault.depositToken(user, 100e6);
        // Tokens sent straight to the vault back nothing and are never paid out against a note.
        token.mint(address(tokenVault), 50e6);
        vm.expectRevert(abi.encodeWithSelector(Vault.BackingExceeded.selector, 100e6 + 1, 100e6));
        tokenVault.pay(user, 100e6 + 1);
        tokenVault.pay(user, 100e6);
        assertEq(tokenVault.backed(), 0);
    }

    function test_rejectsFeeOnTransferDeposits() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        Vault vault = _newVault(address(fot), CAP, router, weth);
        fot.mint(user, 1_000);
        vm.prank(user);
        fot.approve(address(vault), 1_000);
        vm.expectRevert(abi.encodeWithSelector(Vault.DepositShortfall.selector, 1_000, 990));
        vault.depositToken(user, 1_000);
    }

    function test_payoutRevertsWhenBalanceFallsBelowBacked() public {
        ShrinkableToken shrinking = new ShrinkableToken();
        Vault vault = _newVault(address(shrinking), CAP, router, weth);
        shrinking.mint(user, 1_000);
        vm.prank(user);
        shrinking.approve(address(vault), 1_000);
        vault.depositToken(user, 1_000);
        shrinking.shrink(address(vault), 10);
        vm.expectRevert(abi.encodeWithSelector(Vault.BalanceBelowBacked.selector, 890, 900));
        vault.pay(user, 100);
    }

    function test_nativePayoutToAContractThatRefusesReverts() public {
        nativeVault.depositNative{value: 1 ether}(user);
        address refuser = address(new RejectsNative());
        vm.expectRevert(abi.encodeWithSelector(Vault.NativeTransferFailed.selector, refuser));
        nativeVault.pay(refuser, 1);
        nativeVault.pay(user, 0.4 ether);
        assertEq(user.balance, 0.4 ether);
        assertEq(nativeVault.backed(), 0.6 ether);
    }

    function test_accrueFeeMovesBackedToAccruedFeesWithoutATransfer() public {
        tokenVault.depositToken(user, 100e6);
        vm.expectEmit(address(tokenVault));
        emit Vault.FeeAccrued(1e6);
        tokenVault.accrueFee(1e6);
        assertEq(tokenVault.backed(), 99e6);
        assertEq(tokenVault.accruedFees(), 1e6);
        assertEq(token.balanceOf(address(tokenVault)), 100e6);
        vm.expectRevert(abi.encodeWithSelector(Vault.BackingExceeded.selector, 99e6 + 1, 99e6));
        tokenVault.accrueFee(99e6 + 1);
        vm.expectRevert(Vault.ZeroAmount.selector);
        tokenVault.accrueFee(0);
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, stranger));
        tokenVault.accrueFee(1);
    }

    /// @dev Payouts take only from `backed`: the accrued fees stay in the vault until the sweep.
    function test_payoutsNeverTouchAccruedFees() public {
        tokenVault.depositToken(user, 100e6);
        tokenVault.accrueFee(10e6);
        vm.expectRevert(abi.encodeWithSelector(Vault.BackingExceeded.selector, 90e6 + 1, 90e6));
        tokenVault.pay(user, 90e6 + 1);
        tokenVault.pay(user, 90e6);
        assertEq(tokenVault.backed(), 0);
        assertEq(tokenVault.accruedFees(), 10e6);
        assertEq(token.balanceOf(address(tokenVault)), 10e6);
    }

    function test_sweepSendsAccruedFeesToTheFixedRecipientAndLeavesBackedAlone() public {
        address recipient = tokenVault.MOOR_FEE_RECIPIENT();
        tokenVault.depositToken(user, 100e6);
        tokenVault.accrueFee(3e6);
        nativeVault.depositNative{value: 1 ether}(user);
        nativeVault.accrueFee(0.01 ether);

        address anyone = makeAddr("anyone");
        vm.startPrank(anyone);
        vm.expectEmit(address(tokenVault));
        emit Vault.FeesSwept(recipient, 3e6);
        assertEq(tokenVault.sweepFees(), 3e6);
        assertEq(nativeVault.sweepFees(), 0.01 ether);
        assertEq(tokenVault.sweepFees(), 0);
        vm.stopPrank();

        assertEq(token.balanceOf(recipient), 3e6);
        assertEq(recipient.balance, 0.01 ether);
        assertEq(tokenVault.backed(), 97e6);
        assertEq(nativeVault.backed(), 0.99 ether);
        assertEq(token.balanceOf(address(tokenVault)), 97e6);
        assertEq(address(nativeVault).balance, 0.99 ether);
    }

    function test_frozenFeeRecipientBlocksOnlyTheSweep() public {
        BlocklistToken blocklist = new BlocklistToken();
        Vault vault = _newVault(address(blocklist), CAP, router, weth);
        blocklist.mint(user, 100e6);
        vm.prank(user);
        blocklist.approve(address(vault), 100e6);
        vault.depositToken(user, 100e6);
        vault.accrueFee(1e6);
        blocklist.setBlocked(vault.MOOR_FEE_RECIPIENT(), true);

        vm.expectRevert(abi.encodeWithSelector(BlocklistToken.Blocked.selector, vault.MOOR_FEE_RECIPIENT()));
        vault.sweepFees();
        vault.pay(user, 50e6);
        vault.accrueFee(1e6);
        assertEq(vault.accruedFees(), 2e6);
        assertEq(vault.backed(), 48e6);
        assertEq(blocklist.balanceOf(address(vault)), 50e6);
    }

    /// @dev A sweep leaves the balance covering `backed`; a token that lost balance under the vault fails the sweep.
    function test_sweepRevertsWhenBalanceWouldFallBelowBacked() public {
        ShrinkableToken shrinking = new ShrinkableToken();
        Vault vault = _newVault(address(shrinking), CAP, router, weth);
        shrinking.mint(user, 1_000);
        vm.prank(user);
        shrinking.approve(address(vault), 1_000);
        vault.depositToken(user, 1_000);
        vault.accrueFee(100);
        shrinking.shrink(address(vault), 10);
        vm.expectRevert(abi.encodeWithSelector(Vault.BalanceBelowBacked.selector, 890, 900));
        vault.sweepFees();
    }

    /// @dev The only native coin a vault takes outside a deposit is the native vault's own unwrap of swap output, so
    ///      `receive` accepts the wrapped native coin as sender in the native vault and nothing else.
    function test_acceptsNativeOnlyFromTheWrappedNativeCoinInTheNativeVault() public {
        (bool ok,) = address(nativeVault).call{value: 1}("");
        assertFalse(ok);
        (ok,) = address(tokenVault).call{value: 1}("");
        assertFalse(ok);
        vm.deal(address(weth), 1);
        vm.prank(address(weth));
        (ok,) = address(tokenVault).call{value: 1}("");
        assertFalse(ok);
        vm.prank(address(weth));
        (ok,) = address(nativeVault).call{value: 1}("");
        assertTrue(ok);
    }

    /// @dev Between `prepareSwapCredit` and `creditSwap` the output vault's guard is held: no deposit, payout, sweep
    ///      or second swap can move its balance while the output is measured.
    function test_swapCreditHoldsTheGuard() public {
        tokenVault.depositToken(user, 100e6);
        tokenVault.accrueFee(1e6);
        tokenVault.prepareSwapCredit();
        vm.expectRevert(Vault.Reentrancy.selector);
        tokenVault.sweepFees();
        vm.expectRevert(Vault.Reentrancy.selector);
        tokenVault.pay(user, 1);
        vm.expectRevert(Vault.Reentrancy.selector);
        tokenVault.prepareSwapCredit();
        // Output arrives from "the router": above the per-deposit cap is fine, a swap's output is not a deposit.
        token.mint(address(tokenVault), CAP + 1);
        vm.expectRevert(abi.encodeWithSelector(Vault.InsufficientOutput.selector, CAP + 1, CAP + 2));
        tokenVault.creditSwap(CAP + 2);
        assertEq(tokenVault.creditSwap(CAP + 1), CAP + 1);
        assertEq(tokenVault.backed(), 99e6 + CAP + 1);
        vm.expectRevert(Vault.NoSwapPending.selector);
        tokenVault.creditSwap(0);
        tokenVault.sweepFees();
    }

    function test_swapOutRejectsAPathShorterThanOneHop() public {
        tokenVault.depositToken(user, 100e6);
        vm.expectRevert(Vault.PathTooShort.selector);
        tokenVault.swapOut(1, abi.encodePacked(address(token), uint24(100)), 1, address(this));
    }
}
