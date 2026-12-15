// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Proxies} from "../helpers/Proxies.sol";
import {IUniswapV3PoolOracle} from "../../src/interfaces/IUniswapV3PoolOracle.sol";
import {RelayerRegistry} from "../../src/RelayerRegistry.sol";
import {MockERC20} from "../mocks/MockTokens.sol";
import {RelayerRegistryHandler} from "./RelayerRegistryHandler.sol";

contract RelayerRegistryInvariantTest is Test, Proxies {
    uint256 internal constant MIN_STAKE = 1_000e18;

    MockERC20 internal token;
    RelayerRegistry internal registry;
    RelayerRegistryHandler internal handler;

    function setUp() public {
        token = new MockERC20();
        registry = _newRegistry(
            address(token),
            MIN_STAKE,
            7 days,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(0)), address(0), 0, 0)
        );
        handler = new RelayerRegistryHandler(registry, token, 4);
        targetContract(address(handler));
    }

    function invariant_balanceEqualsStakedPlusPending() public view {
        uint256 sum;
        uint256 count = registry.relayerCount();
        for (uint256 i; i < count; ++i) {
            RelayerRegistry.Relayer memory r = registry.relayerInfo(registry.relayerAt(i));
            sum += r.staked + r.pending;
        }
        assertEq(token.balanceOf(address(registry)), sum);
    }

    function invariant_matchesModel() public view {
        uint256 registered;
        for (uint256 i; i < handler.actorCount(); ++i) {
            address actor = handler.actors(i);
            RelayerRegistry.Relayer memory r = registry.relayerInfo(actor);
            assertEq(r.staked, handler.modelStaked(actor), "staked");
            assertEq(r.pending, handler.modelPending(actor), "pending");
            assertEq(r.registered, handler.modelRegistered(actor), "registered");
            assertEq(registry.isActive(actor), r.registered && r.staked >= MIN_STAKE, "active");
            if (r.pending == 0) assertEq(r.unlockAt, 0, "no timer without pending");
            if (r.registered) ++registered;
        }
        assertEq(registry.relayerCount(), registered, "listed once each, never removed");
    }
}
