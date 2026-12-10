// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {RelayerRegistry} from "../../src/RelayerRegistry.sol";
import {MockERC20} from "../mocks/MockTokens.sol";

/// @notice Drives the registry with random valid calls from a fixed set of relayers and keeps an independent model of
///         each relayer's stake and pending amount. Inputs are bounded so every call is valid, which keeps
///         `fail_on_revert` meaningful: a revert here is a bug in the registry, not a bad input.
contract RelayerRegistryHandler is Test {
    RelayerRegistry public immutable registry;
    MockERC20 public immutable token;
    address[] public actors;

    mapping(address actor => uint256) public modelStaked;
    mapping(address actor => uint256) public modelPending;
    mapping(address actor => bool) public modelRegistered;

    uint256 internal constant FUNDING = 1e30;

    constructor(RelayerRegistry registry_, MockERC20 token_, uint256 actorCount) {
        registry = registry_;
        token = token_;
        for (uint256 i; i < actorCount; ++i) {
            address actor = makeAddr(string.concat("relayer-", vm.toString(i)));
            actors.push(actor);
            token.mint(actor, FUNDING);
            vm.prank(actor);
            token.approve(address(registry_), type(uint256).max);
        }
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function register(uint256 seed, uint256 amount) external {
        address actor = _actor(seed);
        if (modelRegistered[actor]) return;
        amount = bound(amount, 0, token.balanceOf(actor));
        vm.prank(actor);
        registry.register("https://relay.example.org", amount);
        modelRegistered[actor] = true;
        modelStaked[actor] += amount;
    }

    function stake(uint256 seed, uint256 amount) external {
        address actor = _actor(seed);
        uint256 balance = token.balanceOf(actor);
        if (!modelRegistered[actor] || balance == 0) return;
        amount = bound(amount, 1, balance);
        vm.prank(actor);
        registry.stake(amount);
        modelStaked[actor] += amount;
    }

    function requestUnstake(uint256 seed, uint256 amount) external {
        address actor = _actor(seed);
        if (modelStaked[actor] == 0) return;
        amount = bound(amount, 1, modelStaked[actor]);
        vm.prank(actor);
        registry.requestUnstake(amount);
        modelStaked[actor] -= amount;
        modelPending[actor] += amount;
    }

    function cancelUnstake(uint256 seed) external {
        address actor = _actor(seed);
        if (modelPending[actor] == 0) return;
        vm.prank(actor);
        registry.cancelUnstake();
        modelStaked[actor] += modelPending[actor];
        modelPending[actor] = 0;
    }

    function withdraw(uint256 seed) external {
        address actor = _actor(seed);
        if (modelPending[actor] == 0) return;
        uint64 unlockAt = registry.relayerInfo(actor).unlockAt;
        if (block.timestamp < unlockAt) return;
        uint256 before = token.balanceOf(actor);
        vm.prank(actor);
        registry.withdraw();
        assertEq(token.balanceOf(actor) - before, modelPending[actor], "withdrawn amount");
        modelPending[actor] = 0;
    }

    function warp(uint256 seconds_) external {
        vm.warp(block.timestamp + bound(seconds_, 0, 10 days));
    }
}
