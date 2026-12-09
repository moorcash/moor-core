// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployRouter} from "../script/DeployRouter.s.sol";
import {MoorRouter} from "../src/MoorRouter.sol";
import {MockAggregator} from "./mocks/RouterMocks.sol";

contract DeployRouterTest is Test {
    address internal constant FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;

    function _setEnv(uint256 chainId, string memory targets) internal {
        vm.setEnv("MOOR_ROUTER_CHAIN_ID", vm.toString(chainId));
        vm.setEnv("MOOR_ROUTER_FEE_RECIPIENT", vm.toString(FEE_RECIPIENT));
        vm.setEnv("MOOR_ROUTER_FEE_BPS", "5");
        vm.setEnv("MOOR_ROUTER_TARGETS", targets);
    }

    // One test on purpose: environment variables are process-wide, so parallel tests would race on them.
    function test_deploysFromEnvironmentAndStopsOnWrongChain() public {
        address a = address(new MockAggregator());
        address b = address(new MockAggregator());
        _setEnv(block.chainid, string.concat(vm.toString(a), ",", vm.toString(b)));

        MoorRouter router = new DeployRouter().run();
        assertEq(router.feeRecipient(), FEE_RECIPIENT);
        assertEq(router.feeBps(), 5);
        address[] memory targets = router.allowedTargets();
        assertEq(targets.length, 2);
        assertEq(targets[0], a);
        assertEq(targets[1], b);

        _setEnv(block.chainid + 1, vm.toString(a));
        DeployRouter script = new DeployRouter();
        vm.expectRevert(abi.encodeWithSelector(DeployRouter.WrongChain.selector, block.chainid + 1, block.chainid));
        script.run();
    }
}
