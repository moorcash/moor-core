// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {IUniswapV3PoolOracle} from "../src/interfaces/IUniswapV3PoolOracle.sol";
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
///         MOOR_REGISTRY_PRICE_ORACLE    the MOOR/WETH Uniswap v3 pool that prices stake burns (ADR-0043 F3); unset
///                                       deploys no relay router and burns nothing
///         MOOR_REGISTRY_WRAPPED_NATIVE  the WETH that pool pairs with the stake token (required with the oracle)
///         MOOR_REGISTRY_BURN_BPS        share of each relayer fee burned, in basis points (required with the oracle)
///         MOOR_REGISTRY_TWAP_WINDOW     seconds the price averages over (default 1800, 30 minutes)
contract DeployRegistry is Script {
    uint64 internal constant DEFAULT_UNSTAKE_DELAY = 7 days;
    uint32 internal constant DEFAULT_TWAP_WINDOW = 30 minutes;

    error WrongChain(uint256 expected, uint256 actual);
    error DelayTooLarge(uint256 delay);

    function run() external returns (RelayerRegistry registry) {
        uint256 expectedChainId = vm.envUint("MOOR_REGISTRY_CHAIN_ID");
        if (block.chainid != expectedChainId) revert WrongChain(expectedChainId, block.chainid);

        address stakeToken = vm.envAddress("MOOR_REGISTRY_STAKE_TOKEN");
        uint256 minStake = vm.envUint("MOOR_REGISTRY_MIN_STAKE");
        uint256 delay = vm.envOr("MOOR_REGISTRY_UNSTAKE_DELAY", uint256(DEFAULT_UNSTAKE_DELAY));
        if (delay > type(uint64).max) revert DelayTooLarge(delay);

        RelayerRegistry.BurnConfig memory burn = RelayerRegistry.BurnConfig({
            priceOracle: IUniswapV3PoolOracle(vm.envOr("MOOR_REGISTRY_PRICE_ORACLE", address(0))),
            wrappedNative: address(0),
            burnBps: 0,
            twapWindow: 0
        });
        if (address(burn.priceOracle) != address(0)) {
            burn.wrappedNative = vm.envAddress("MOOR_REGISTRY_WRAPPED_NATIVE");
            burn.burnBps = uint16(vm.envUint("MOOR_REGISTRY_BURN_BPS"));
            burn.twapWindow = uint32(vm.envOr("MOOR_REGISTRY_TWAP_WINDOW", uint256(DEFAULT_TWAP_WINDOW)));
        }

        vm.startBroadcast();
        registry = new RelayerRegistry(stakeToken, minStake, uint64(delay), burn);
        vm.stopBroadcast();
    }
}
