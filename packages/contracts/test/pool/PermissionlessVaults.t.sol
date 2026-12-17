// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {VaultFactory} from "../../src/pool/VaultFactory.sol";
import {PoolFixtureTest} from "./PoolFixtureTest.sol";

/// @notice ADR-0047: a token with no vault gets one the first time it is deposited or is a swap's output, created by
///         whoever submits that transaction, at the address the factory predicts, with no cap and no vote. The
///         fixtures' real proofs still verify, since asset ids come from the token address alone.
contract PermissionlessVaultsTest is PoolFixtureTest {
    uint256 internal constant NO_CAP = type(uint128).max;

    function setUp() public override {
        super.setUp();
        // The same chain, but a Pool that lists no token: only the native coin has a vault.
        vm.revertToState(beforeDeployment);
        _deployToken("MockTokens.sol:MockERC20");
        _deploySwapSide();
        _deployPoolListing(poolAddress, new address[](0), new uint256[](0), NATIVE_CAP);
        usdc.mint(alice, 5_000e6);
        address usdcVaultToBe = _predicted(usdcAddress);
        vm.prank(alice);
        usdc.approve(usdcVaultToBe, type(uint256).max);
        vm.deal(alice, 5 ether);
    }

    function test_aFirstDepositCreatesTheVaultWhereTheFactorySaid() public {
        assertEq(address(pool.vaultOf(usdcAddress)), address(0));
        address predicted = _predicted(usdcAddress);

        vm.expectEmit(address(vaultFactory));
        emit VaultFactory.VaultCreated(address(pool), usdcAddress, predicted);
        _submit(DEPOSIT_USDC);

        Vault vault = pool.vaultOf(usdcAddress);
        assertEq(address(vault), predicted);
        assertEq(vault.pool(), address(pool));
        assertEq(vault.token(), usdcAddress);
        assertEq(vault.depositCap(), NO_CAP);
        assertEq(address(vault.swapRouter()), address(router));
        assertEq(vault.backed() + vault.accruedFees(), usdc.balanceOf(predicted));
        assertEq(vault.backed(), 1_000e6);
        assertEq(vault.accruedFees(), USDC_DEPOSIT_FEE);
        assertEq(pool.tokens().length, 1);
    }

    /// @dev The whole P1 flow and a swap into a token nobody has deposited: the swap creates DAI's vault and credits
    ///      the router's output there.
    function test_aSwapOutputCreatesItsVault() public {
        _submitUpTo(SWAP_SETUP);
        assertEq(address(pool.vaultOf(daiAddress)), address(0));

        _submitSwap(_loadSwap(SWAP_USDC_DAI));

        Vault vault = pool.vaultOf(daiAddress);
        assertEq(address(vault), _predicted(daiAddress));
        assertGt(vault.backed(), 0);
        assertEq(vault.backed(), dai.balanceOf(address(vault)));
        assertEq(pool.tokens().length, 2);
    }

    function test_aRevertedTransactionCreatesNothing() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.txn.proof[0] ^= 0x01;
        _expectRevert(f, abi.encodeWithSelector(Pool.InvalidProof.selector));
        assertEq(address(pool.vaultOf(usdcAddress)), address(0));
        assertEq(_predicted(usdcAddress).code.length, 0);
    }

    function test_aDepositOfSomethingThatIsNotATokenIsRefused() public {
        Fixture memory f = _load(DEPOSIT_USDC);
        f.ext.token = makeAddr("an account, not a token");
        _expectRevert(f, abi.encodeWithSelector(VaultFactory.InvalidToken.selector, f.ext.token));
    }

    /// @dev Only deposits and swap outputs create vaults: a withdrawal or swap input of a token with no vault cannot
    ///      spend any note, so it is refused before the proof is checked.
    function test_aWithdrawalOfATokenWithNoVaultIsRefused() public {
        _submitUpTo(RELAYED_USDC_WITHDRAWAL);
        Fixture memory f = _load(RELAYED_USDC_WITHDRAWAL);
        f.ext.token = daiAddress;
        _expectRevert(f, abi.encodeWithSelector(Pool.UnknownToken.selector, daiAddress));
    }

    /// @dev A vault someone else asks the factory for is that caller's, at another address: it can never take the
    ///      place of the Pool's.
    function test_vaultsMadeByOthersAreNotThePools() public {
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        Vault squatted = vaultFactory.createVault(usdcAddress, NO_CAP, _swapRouter(), _wrappedNative());
        assertEq(squatted.pool(), stranger);
        assertTrue(address(squatted) != _predicted(usdcAddress));

        _submit(DEPOSIT_USDC);
        assertEq(address(pool.vaultOf(usdcAddress)), _predicted(usdcAddress));
    }

    function _predicted(address token) internal view returns (address) {
        return vaultFactory.vaultAddress(address(pool), token, NO_CAP, _swapRouter(), _wrappedNative());
    }
}
