// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {RelayerRegistry} from "../src/RelayerRegistry.sol";

/// @notice Deploys the relayer registry. It is deployed once, on Robinhood Chain, and lists relayers for every chain.
///         Every constructor argument comes from the environment and is fixed for the life of the contract, so check
///         them before broadcasting. No key is read here: pass the signer to forge (`--account`, `--ledger` or
///         `--interactive`), never through a file in the repo.
///         Required environment variables:
///         MOOR_REGISTRY_CHAIN_ID        chain id the arguments were prepared for; the script stops on any other chain
///         MOOR_REGISTRY_STAKE_TOKEN     ERC-20 address relayers stake
///         MOOR_REGISTRY_MIN_STAKE       stake a relayer needs to be listed as active, in the token's base units
///         Optional:
///         MOOR_REGISTRY_UNSTAKE_DELAY   seconds between an unstake request and withdrawal (default 604800, 7 days)
contract DeployRegistry is Script {
    uint64 internal constant DEFAULT_UNSTAKE_DELAY = 7 days;

    error WrongChain(uint256 expected, uint256 actual);
    error DelayTooLarge(uint256 delay);

    function run() external returns (RelayerRegistry registry) {
        uint256 expectedChainId = vm.envUint("MOOR_REGISTRY_CHAIN_ID");
        if (block.chainid != expectedChainId) revert WrongChain(expectedChainId, block.chainid);

        address stakeToken = vm.envAddress("MOOR_REGISTRY_STAKE_TOKEN");
        uint256 minStake = vm.envUint("MOOR_REGISTRY_MIN_STAKE");
        uint256 delay = vm.envOr("MOOR_REGISTRY_UNSTAKE_DELAY", uint256(DEFAULT_UNSTAKE_DELAY));
        if (delay > type(uint64).max) revert DelayTooLarge(delay);

        vm.startBroadcast();
        registry = new RelayerRegistry(stakeToken, minStake, uint64(delay));
        vm.stopBroadcast();
    }
}
