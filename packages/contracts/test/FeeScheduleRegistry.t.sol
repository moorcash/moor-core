// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeScheduleRegistry} from "../src/FeeScheduleRegistry.sol";

contract FeeScheduleRegistryTest is Test {
    FeeScheduleRegistry internal registry;

    function setUp() public {
        registry = new FeeScheduleRegistry();
    }

    function test_returnsConfirmedRates() public view {
        assertEq(registry.protocolFeeBps(FeeScheduleRegistry.Activity.PrivateSwap), 20);
        assertEq(registry.protocolFeeBps(FeeScheduleRegistry.Activity.PrivateSend), 10);
        assertEq(registry.protocolFeeBps(FeeScheduleRegistry.Activity.PrivateReceive), 0);
        assertEq(registry.protocolFeeBps(FeeScheduleRegistry.Activity.Deposit), 0);
        assertEq(registry.protocolFeeBps(FeeScheduleRegistry.Activity.Withdraw), 0);
        assertEq(registry.bpsDenominator(), 10_000);
    }

    function testFuzz_noRateExceedsTwentyBps(uint8 raw) public view {
        FeeScheduleRegistry.Activity activity = FeeScheduleRegistry.Activity(bound(raw, 0, 4));
        assertLe(registry.protocolFeeBps(activity), 20);
    }
}
