// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ProtocolFeeSchedule} from "../src/ProtocolFeeSchedule.sol";

contract ProtocolFeeScheduleTest is Test {
    function test_ratesMatchConfirmedSchedule() public pure {
        assertEq(ProtocolFeeSchedule.PRIVATE_SWAP_BPS, 20, "Private Swap is 0.20%");
        assertEq(ProtocolFeeSchedule.PRIVATE_SEND_BPS, 10, "Private Send is 0.10%");
        assertEq(ProtocolFeeSchedule.PRIVATE_RECEIVE_BPS, 0, "Receive is free");
        assertEq(ProtocolFeeSchedule.DEPOSIT_BPS, 0, "Deposit is free");
        assertEq(ProtocolFeeSchedule.WITHDRAW_BPS, 0, "Withdraw is free");
        assertEq(ProtocolFeeSchedule.BPS_DENOMINATOR, 10_000);
    }
}
