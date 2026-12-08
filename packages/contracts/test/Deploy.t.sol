// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {LocalOnly} from "../script/LocalOnly.sol";

contract DeployTest is Test {
    function test_deploysOnAnvil() public {
        vm.chainId(31_337);
        Deploy.Deployment memory d = new Deploy().run();
        assertTrue(address(d.feeSchedule) != address(0));
        assertEq(d.allowlist.assetCount(), 0);
        assertEq(d.verifiers.registrar(), address(0));
        assertEq(d.verifiers.entryCount(), 0);
    }

    function testFuzz_refusesEveryOtherChain(uint64 chainId) public {
        vm.assume(chainId != 31_337);
        vm.chainId(chainId);
        Deploy deploy = new Deploy();
        vm.expectRevert(abi.encodeWithSelector(LocalOnly.NotLocalChain.selector, uint256(chainId)));
        deploy.run();
    }
}
