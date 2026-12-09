// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployLimit} from "../script/DeployLimit.s.sol";
import {MoorLimit} from "../src/MoorLimit.sol";
import {MockVenue} from "./mocks/LimitMocks.sol";

contract DeployLimitTest is Test {
    address internal constant FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;

    function _setEnv(uint256 chainId, string memory targets) internal {
        vm.setEnv("MOOR_LIMIT_CHAIN_ID", vm.toString(chainId));
        vm.setEnv("MOOR_LIMIT_FEE_RECIPIENT", vm.toString(FEE_RECIPIENT));
        vm.setEnv("MOOR_LIMIT_FEE_BPS", "5");
        vm.setEnv("MOOR_LIMIT_TARGETS", targets);
    }

    // One test on purpose: environment variables are process-wide, so parallel tests would race on them.
    function test_deploysFromEnvironmentAndStopsOnWrongChain() public {
        address venue = address(new MockVenue());
        _setEnv(block.chainid, vm.toString(venue));

        MoorLimit limit = new DeployLimit().run();
        assertEq(limit.feeRecipient(), FEE_RECIPIENT);
        assertEq(limit.feeBps(), 5);
        address[] memory targets = limit.allowedTargets();
        assertEq(targets.length, 1);
        assertEq(targets[0], venue);

        _setEnv(block.chainid + 1, vm.toString(venue));
        DeployLimit script = new DeployLimit();
        vm.expectRevert(abi.encodeWithSelector(DeployLimit.WrongChain.selector, block.chainid + 1, block.chainid));
        script.run();
    }
}
