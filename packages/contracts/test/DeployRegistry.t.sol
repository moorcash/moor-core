// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployRegistry} from "../script/DeployRegistry.s.sol";
import {Governance} from "../src/governance/Governance.sol";
import {RelayerRegistry} from "../src/RelayerRegistry.sol";
import {MockERC20} from "./mocks/MockTokens.sol";

contract DeployRegistryTest is Test {
    // One test on purpose: environment variables are process-wide, so parallel tests would race on them.
    function test_deploysFromEnvironmentWithDefaultDelayAndStopsOnWrongChain() public {
        address token = address(new MockERC20());
        vm.setEnv("MOOR_REGISTRY_CHAIN_ID", vm.toString(block.chainid));
        vm.setEnv("MOOR_REGISTRY_STAKE_TOKEN", vm.toString(token));
        vm.setEnv("MOOR_REGISTRY_MIN_STAKE", "1000");
        vm.setEnv("MOOR_REGISTRY_UNSTAKE_DELAY", "");
        address governance = address(new Governance(address(this)));
        vm.setEnv("MOOR_REGISTRY_GOVERNANCE", vm.toString(governance));

        RelayerRegistry registry = new DeployRegistry().run();
        assertEq(address(registry.stakeToken()), token);
        assertEq(registry.minStake(), 1000);
        assertEq(registry.unstakeDelay(), 7 days);
        assertEq(registry.governance(), governance);
        assertEq(registry.router(), address(0));

        vm.setEnv("MOOR_REGISTRY_UNSTAKE_DELAY", "86400");
        registry = new DeployRegistry().run();
        assertEq(registry.unstakeDelay(), 1 days);

        uint256 tooLong = uint256(type(uint64).max) + 1;
        vm.setEnv("MOOR_REGISTRY_UNSTAKE_DELAY", vm.toString(tooLong));
        DeployRegistry tooLongScript = new DeployRegistry();
        vm.expectRevert(abi.encodeWithSelector(DeployRegistry.DelayTooLarge.selector, tooLong));
        tooLongScript.run();
        vm.setEnv("MOOR_REGISTRY_UNSTAKE_DELAY", "");

        vm.setEnv("MOOR_REGISTRY_CHAIN_ID", vm.toString(block.chainid + 1));
        DeployRegistry script = new DeployRegistry();
        vm.expectRevert(abi.encodeWithSelector(DeployRegistry.WrongChain.selector, block.chainid + 1, block.chainid));
        script.run();
    }
}
