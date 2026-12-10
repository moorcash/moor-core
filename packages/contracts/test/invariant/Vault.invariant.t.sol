// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../mocks/MockTokens.sol";
import {VaultHandler} from "./VaultHandler.sol";

/// @notice ADR-0002 for each vault, after any sequence of deposits, payouts, fee accruals and sweeps:
///         backed == deposits - payouts - fees accrued, accruedFees == fees accrued - fees swept, and the balance is
///         exactly backed + accruedFees. Swept fees reach only the fixed fee recipient.
contract VaultInvariantTest is Test {
    address internal constant FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;

    MockERC20 internal token;
    VaultHandler internal handler;

    function setUp() public {
        token = new MockERC20();
        handler = new VaultHandler(token);
        targetContract(address(handler));
    }

    function invariant_tokenVaultBalanceIsBackedPlusAccruedFees() public view {
        uint256 backed = handler.tokenIn() - handler.tokenOut() - handler.tokenFeesAccrued();
        uint256 fees = handler.tokenFeesAccrued() - handler.tokenFeesSwept();
        assertEq(handler.tokenVault().backed(), backed);
        assertEq(handler.tokenVault().accruedFees(), fees);
        assertEq(token.balanceOf(address(handler.tokenVault())), backed + fees);
        assertEq(token.balanceOf(FEE_RECIPIENT), handler.tokenFeesSwept());
    }

    function invariant_nativeVaultBalanceIsBackedPlusAccruedFees() public view {
        uint256 backed = handler.nativeIn() - handler.nativeOut() - handler.nativeFeesAccrued();
        uint256 fees = handler.nativeFeesAccrued() - handler.nativeFeesSwept();
        assertEq(handler.nativeVault().backed(), backed);
        assertEq(handler.nativeVault().accruedFees(), fees);
        assertEq(address(handler.nativeVault()).balance, backed + fees);
        assertEq(FEE_RECIPIENT.balance, handler.nativeFeesSwept());
    }
}
