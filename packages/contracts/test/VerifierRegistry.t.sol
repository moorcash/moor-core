// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IVerifier} from "../src/interfaces/IVerifier.sol";
import {VerifierRegistry} from "../src/VerifierRegistry.sol";
import {MockVerifier_NOT_SECURE} from "./mocks/MockVerifier_NOT_SECURE.sol";

contract VerifierRegistryTest is Test {
    bytes32 internal constant V1 = "mock-v1";
    bytes32 internal constant V2 = "mock-v2";
    bytes32 internal constant TRANSFER = "mock-transfer";

    address internal registrar = makeAddr("registrar");
    VerifierRegistry internal registry;
    MockVerifier_NOT_SECURE internal v1Transfer;

    function setUp() public {
        v1Transfer = new MockVerifier_NOT_SECURE(V1, TRANSFER, true);
        VerifierRegistry.Entry[] memory initial = new VerifierRegistry.Entry[](1);
        initial[0] = VerifierRegistry.Entry(V1, TRANSFER, v1Transfer);
        registry = new VerifierRegistry(registrar, initial);
    }

    function test_resolvesConstructorEntry() public view {
        assertEq(address(registry.verifierOf(V1, TRANSFER)), address(v1Transfer));
        assertEq(registry.verifierCodeHash(V1, TRANSFER), address(v1Transfer).codehash);
        assertEq(registry.entryCount(), 1);
    }

    function test_unknownPairRevertsWithoutFallback() public {
        vm.expectRevert(abi.encodeWithSelector(VerifierRegistry.UnknownPair.selector, V2, TRANSFER));
        registry.verifierOf(V2, TRANSFER);
    }

    function test_registrarAppendsNewPair() public {
        MockVerifier_NOT_SECURE v2 = new MockVerifier_NOT_SECURE(V2, TRANSFER, true);
        vm.prank(registrar);
        registry.register(V2, TRANSFER, v2);
        assertEq(address(registry.verifierOf(V2, TRANSFER)), address(v2));
        assertEq(address(registry.verifierOf(V1, TRANSFER)), address(v1Transfer));
        assertEq(registry.entryCount(), 2);
    }

    function test_existingPairCanNeverBeReplaced() public {
        MockVerifier_NOT_SECURE rogue = new MockVerifier_NOT_SECURE(V1, TRANSFER, true);
        vm.prank(registrar);
        vm.expectRevert(
            abi.encodeWithSelector(VerifierRegistry.AlreadyRegistered.selector, V1, TRANSFER, address(v1Transfer))
        );
        registry.register(V1, TRANSFER, rogue);
    }

    function test_rejectsVerifierDeclaringAnotherPair() public {
        MockVerifier_NOT_SECURE wrong = new MockVerifier_NOT_SECURE(V1, TRANSFER, true);
        vm.prank(registrar);
        vm.expectRevert(
            abi.encodeWithSelector(VerifierRegistry.VerifierPairMismatch.selector, V2, TRANSFER, address(wrong))
        );
        registry.register(V2, TRANSFER, wrong);
    }

    function test_rejectsZeroIdentifiersAndCodelessVerifier() public {
        vm.startPrank(registrar);
        vm.expectRevert(VerifierRegistry.ZeroIdentifier.selector);
        registry.register(bytes32(0), TRANSFER, v1Transfer);
        address eoa = makeAddr("eoa");
        vm.expectRevert(abi.encodeWithSelector(VerifierRegistry.VerifierWithoutCode.selector, eoa));
        registry.register(V2, TRANSFER, IVerifier(eoa));
        vm.stopPrank();
    }

    function testFuzz_onlyRegistrarCanAppend(address caller) public {
        vm.assume(caller != registrar);
        MockVerifier_NOT_SECURE v2 = new MockVerifier_NOT_SECURE(V2, TRANSFER, true);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(VerifierRegistry.NotRegistrar.selector, caller));
        registry.register(V2, TRANSFER, v2);
    }

    function testFuzz_registryWithoutRegistrarIsFinal(address caller) public {
        VerifierRegistry finalRegistry = new VerifierRegistry(address(0), new VerifierRegistry.Entry[](0));
        MockVerifier_NOT_SECURE v2 = new MockVerifier_NOT_SECURE(V2, TRANSFER, true);
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(VerifierRegistry.NotRegistrar.selector, caller));
        finalRegistry.register(V2, TRANSFER, v2);
    }

    function test_mockVerifierChecksItsOwnPair() public view {
        bytes32[] memory inputs = new bytes32[](0);
        assertTrue(v1Transfer.verify(V1, TRANSFER, "", inputs));
        assertFalse(v1Transfer.verify(V2, TRANSFER, "", inputs));
    }

    function test_mockVerifierRefusesNonLocalChain() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(MockVerifier_NOT_SECURE.MockOutsideLocalChain.selector, 1));
        new MockVerifier_NOT_SECURE(V1, TRANSFER, true);
    }
}
