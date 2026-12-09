// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {MoorLimit} from "../src/MoorLimit.sol";

/// @notice Deploys the public limit order contract. Every constructor argument comes from the environment and is fixed
///         for the life of the contract, so check them before broadcasting. No key is read here: pass the signer to
///         forge (`--account`, `--ledger` or `--interactive`), never through a file in the repo.
///         Required environment variables:
///         MOOR_LIMIT_CHAIN_ID       chain id the arguments were prepared for; the script stops on any other chain
///         MOOR_LIMIT_FEE_RECIPIENT  address that receives the fee on each fill
///         MOOR_LIMIT_FEE_BPS        fee in basis points (5 = 0.05%), at most MoorLimit.MAX_FEE_BPS
///         MOOR_LIMIT_TARGETS        comma-separated venue addresses for this chain (Uniswap SwapRouter02)
contract DeployLimit is Script {
    error WrongChain(uint256 expected, uint256 actual);

    function run() external returns (MoorLimit limit) {
        uint256 expectedChainId = vm.envUint("MOOR_LIMIT_CHAIN_ID");
        if (block.chainid != expectedChainId) revert WrongChain(expectedChainId, block.chainid);

        address feeRecipient = vm.envAddress("MOOR_LIMIT_FEE_RECIPIENT");
        uint256 feeBps = vm.envUint("MOOR_LIMIT_FEE_BPS");
        address[] memory targets = vm.envAddress("MOOR_LIMIT_TARGETS", ",");

        vm.startBroadcast();
        limit = new MoorLimit(feeRecipient, feeBps, targets);
        vm.stopBroadcast();
    }
}
