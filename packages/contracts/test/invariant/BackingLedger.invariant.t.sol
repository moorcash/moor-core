// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ExposedLedger} from "../mocks/LedgerHarnesses.sol";
import {MockERC20} from "../mocks/MockTokens.sol";
import {BackingLedgerHandler} from "./BackingLedgerHandler.sol";

contract BackingLedgerInvariantTest is Test {
    ExposedLedger internal ledger;
    BackingLedgerHandler internal handler;

    function setUp() public {
        ledger = new ExposedLedger();
        handler = new BackingLedgerHandler(ledger, new MockERC20(), new MockERC20());
        targetContract(address(handler));
    }

    function invariant_matchesIndependentModel() public view {
        for (uint256 i; i < 2; ++i) {
            address asset = address(handler.tokens(i));
            assertEq(ledger.backed(ledger.HOME_CHAIN_ID(), asset), handler.modelBacked(asset), "backed");
            assertEq(ledger.claims(ledger.HOME_CHAIN_ID(), asset), handler.modelClaims(asset), "claims");
        }
    }

    function invariant_claimsNeverExceedBacked() public view {
        for (uint256 i; i < 2; ++i) {
            address asset = address(handler.tokens(i));
            assertLe(ledger.claims(ledger.HOME_CHAIN_ID(), asset), ledger.backed(ledger.HOME_CHAIN_ID(), asset));
        }
    }

    function invariant_balanceCoversBacked() public view {
        for (uint256 i; i < 2; ++i) {
            MockERC20 t = handler.tokens(i);
            assertGe(t.balanceOf(address(ledger)), ledger.backed(ledger.HOME_CHAIN_ID(), address(t)));
        }
    }

    function invariant_overLimitAttemptsNeverSucceed() public view {
        assertEq(handler.overdrawSucceeded(), 0);
        assertEq(handler.overclaimSucceeded(), 0);
    }

    function invariant_hostileTokenAttemptsNeverSucceed() public view {
        assertEq(handler.hostileSucceeded(), 0);
        uint256 home = ledger.HOME_CHAIN_ID();
        assertEq(ledger.backed(home, address(handler.feeOnTransfer())), 0, "fee-on-transfer never backed");
        assertEq(ledger.backed(home, address(handler.reentrant())), 0, "re-entrant deposit never backed");
        address shrinkable = address(handler.shrinkable());
        assertEq(ledger.backed(home, shrinkable), handler.modelBacked(shrinkable), "shrunk asset frozen at model");
    }
}
