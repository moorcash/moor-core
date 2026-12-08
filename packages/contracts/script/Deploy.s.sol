// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {AssetAllowlist} from "../src/AssetAllowlist.sol";
import {FeeScheduleRegistry} from "../src/FeeScheduleRegistry.sol";
import {VerifierRegistry} from "../src/VerifierRegistry.sol";
import {LocalOnly} from "./LocalOnly.sol";

/// @notice Deploys the prototypes to a local Anvil chain only. See packages/contracts/README.md.
///         Optional environment variables (local addresses, never keys):
///         MOOR_LOCAL_ASSETS              comma-separated token addresses for the allowlist (default: empty)
///         MOOR_LOCAL_VERIFIER_REGISTRAR  address allowed to append verifiers (default: none, registry is final)
contract Deploy is Script, LocalOnly {
    struct Deployment {
        FeeScheduleRegistry feeSchedule;
        AssetAllowlist allowlist;
        VerifierRegistry verifiers;
    }

    function run() external returns (Deployment memory deployment) {
        _requireLocalChain();

        address[] memory assets = vm.envOr("MOOR_LOCAL_ASSETS", ",", new address[](0));
        address registrar = vm.envOr("MOOR_LOCAL_VERIFIER_REGISTRAR", address(0));

        vm.startBroadcast();
        deployment.feeSchedule = new FeeScheduleRegistry();
        deployment.allowlist = new AssetAllowlist(assets);
        deployment.verifiers = new VerifierRegistry(registrar, new VerifierRegistry.Entry[](0));
        vm.stopBroadcast();
    }
}
