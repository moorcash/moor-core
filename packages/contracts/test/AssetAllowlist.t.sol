// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AssetAllowlist} from "../src/AssetAllowlist.sol";
import {MockERC20} from "./mocks/MockTokens.sol";

contract AssetAllowlistTest is Test {
    function _list(address a, address b) internal pure returns (address[] memory assets) {
        assets = new address[](2);
        assets[0] = a;
        assets[1] = b;
    }

    function test_storesConstructorList() public {
        address a = address(new MockERC20());
        address b = address(new MockERC20());
        AssetAllowlist list = new AssetAllowlist(_list(a, b));
        assertTrue(list.isAllowed(a));
        assertTrue(list.isAllowed(b));
        assertEq(list.assetCount(), 2);
        assertEq(list.assets()[1], b);
    }

    function test_emptyListIsValid() public {
        AssetAllowlist list = new AssetAllowlist(new address[](0));
        assertEq(list.assetCount(), 0);
    }

    function test_rejectsDuplicates() public {
        address a = address(new MockERC20());
        vm.expectRevert(abi.encodeWithSelector(AssetAllowlist.DuplicateAsset.selector, a));
        new AssetAllowlist(_list(a, a));
    }

    function test_rejectsZeroAddress() public {
        address a = address(new MockERC20());
        vm.expectRevert(AssetAllowlist.ZeroAddressAsset.selector);
        new AssetAllowlist(_list(a, address(0)));
    }

    function test_rejectsAddressWithoutCode() public {
        address a = address(new MockERC20());
        address eoa = makeAddr("eoa");
        vm.expectRevert(abi.encodeWithSelector(AssetAllowlist.AssetWithoutCode.selector, eoa));
        new AssetAllowlist(_list(a, eoa));
    }

    function testFuzz_unlistedAssetIsNotAllowed(address probe) public {
        address a = address(new MockERC20());
        address b = address(new MockERC20());
        vm.assume(probe != a && probe != b);
        assertFalse(new AssetAllowlist(_list(a, b)).isAllowed(probe));
    }
}
