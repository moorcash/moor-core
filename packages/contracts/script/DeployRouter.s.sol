// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {MoorRouter} from "../src/MoorRouter.sol";

/// @notice Deploys the public swap router. Every constructor argument comes from the environment and is fixed for the
///         life of the contract, so check them before broadcasting. No key is read here: pass the signer to forge
///         (`--account`, `--ledger` or `--interactive`), never through a file in the repo.
///         Required environment variables:
///         MOOR_ROUTER_CHAIN_ID       chain id the arguments were prepared for; the script stops on any other chain
///         MOOR_ROUTER_FEE_RECIPIENT  address that receives the public swap fee
///         MOOR_ROUTER_FEE_BPS        fee in basis points (5 = 0.05%), at most MoorRouter.MAX_FEE_BPS
///         MOOR_ROUTER_TARGETS        comma-separated aggregator router addresses for this chain
contract DeployRouter is Script {
    error WrongChain(uint256 expected, uint256 actual);

    function run() external returns (MoorRouter router) {
        uint256 expectedChainId = vm.envUint("MOOR_ROUTER_CHAIN_ID");
        if (block.chainid != expectedChainId) revert WrongChain(expectedChainId, block.chainid);

        address feeRecipient = vm.envAddress("MOOR_ROUTER_FEE_RECIPIENT");
        uint256 feeBps = vm.envUint("MOOR_ROUTER_FEE_BPS");
        address[] memory targets = vm.envAddress("MOOR_ROUTER_TARGETS", ",");

        vm.startBroadcast();
        router = new MoorRouter(feeRecipient, feeBps, targets);
        vm.stopBroadcast();
    }
}
