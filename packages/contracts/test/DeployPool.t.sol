// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {DeployPool} from "../script/DeployPool.s.sol";
import {Governance} from "../src/governance/Governance.sol";
import {Pool} from "../src/pool/Pool.sol";
import {SwapAdapter} from "../src/pool/SwapAdapter.sol";
import {JoinSplitVerifier_UNSAFE_TEST_KEYS} from "../src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol";
import {MockERC20} from "./mocks/MockTokens.sol";
import {MockSwapRouter02, MockWETH9} from "./mocks/PrivateSwapMocks.sol";

contract DeployPoolTest is Test {
    // One test on purpose: environment variables are process-wide, so parallel tests would race on them.
    function test_deploysFromEnvironmentAndKeepsTheUnsafeVerifierOnTestChains() public {
        vm.chainId(31_337);
        address usdc = address(new MockERC20());
        vm.setEnv("MOOR_POOL_CHAIN_ID", "31337");
        vm.setEnv("MOOR_POOL_NATIVE_CAP", "10000000000000000000");
        vm.setEnv("MOOR_POOL_MAX_RELAYER_FEE", "10000000000000000");
        // Unset: refunds are on with the small default cap.
        vm.setEnv("MOOR_POOL_MAX_REFUND", "");
        vm.setEnv("MOOR_POOL_TOKENS", vm.toString(usdc));
        vm.setEnv("MOOR_POOL_TOKEN_CAPS", "10000000000");
        vm.setEnv("MOOR_POOL_VERIFIER", "");
        address router = address(new MockSwapRouter02());
        address weth = address(new MockWETH9());
        vm.setEnv("MOOR_POOL_SWAP_ROUTER", vm.toString(router));
        vm.setEnv("MOOR_POOL_WRAPPED_NATIVE", vm.toString(weth));
        vm.setEnv("MOOR_POOL_GOVERNANCE", "");
        vm.setEnv("MOOR_GOVERNANCE_TOKEN_SETTER", "");

        Pool pool = new DeployPool().run();
        // No governance given on a test chain: a new one with no token, which the sender may set once.
        Governance governance = Governance(pool.governance());
        assertEq(address(governance.token()), address(0));
        assertEq(governance.tokenSetter(), address(this));
        // Every vault reads its implementation from one beacon that only governance can point elsewhere.
        assertEq(UpgradeableBeacon(pool.vaultFactory().beacon()).owner(), address(governance));
        assertTrue(JoinSplitVerifier_UNSAFE_TEST_KEYS(address(pool.verifier())).UNSAFE_TEST_KEYS());
        assertEq(pool.nativeVault().depositCap(), 10 ether);
        assertEq(pool.vaultOf(usdc).depositCap(), 10_000e6);
        assertEq(pool.vaultOf(usdc).pool(), address(pool));
        assertEq(pool.maxRelayerFee(), 0.01 ether);
        assertEq(pool.maxRefund(), 0.001 ether);
        assertEq(address(pool.swapRouter()), router);
        assertEq(address(pool.wrappedNative()), weth);
        assertEq(address(pool.vaultOf(usdc).swapRouter()), router);
        assertEq(address(pool.nativeVault().wrappedNative()), weth);

        // Base Sepolia may reuse an UNSAFE verifier; any other chain refuses it, deployed or passed in. Refunds off
        // here, as an explicit choice.
        address unsafeVerifier = address(pool.verifier());
        vm.chainId(84_532);
        vm.setEnv("MOOR_POOL_CHAIN_ID", "84532");
        vm.setEnv("MOOR_POOL_VERIFIER", vm.toString(unsafeVerifier));
        vm.setEnv("MOOR_POOL_MAX_REFUND", "0");
        vm.setEnv("MOOR_POOL_GOVERNANCE", vm.toString(address(governance)));
        // No router given: the script deploys a SwapAdapter behind a governed proxy (ADR-0047).
        vm.setEnv("MOOR_POOL_SWAP_ROUTER", "");
        vm.setEnv("MOOR_SWAP_V2_FACTORY", vm.toString(router));
        vm.setEnv("MOOR_SWAP_V3_FACTORY", vm.toString(usdc));
        vm.setEnv("MOOR_SWAP_V4_POOL_MANAGER", vm.toString(weth));
        pool = new DeployPool().run();
        SwapAdapter adapter = SwapAdapter(payable(address(pool.swapRouter())));
        assertEq(address(adapter.v2Factory()), router);
        assertEq(address(adapter.v3Factory()), usdc);
        assertEq(address(adapter.poolManager()), weth);
        assertEq(address(adapter.wrappedNative()), weth);
        assertEq(adapter.governance(), address(governance));
        assertEq(address(pool.nativeVault().swapRouter()), address(adapter));
        vm.setEnv("MOOR_POOL_SWAP_ROUTER", vm.toString(router));
        assertEq(address(pool.verifier()), unsafeVerifier);
        assertEq(pool.maxRefund(), 0);
        assertEq(pool.governance(), address(governance));

        vm.chainId(8_453);
        vm.setEnv("MOOR_POOL_CHAIN_ID", "8453");
        // A new governance outside the test chains needs its token setter named.
        vm.setEnv("MOOR_POOL_GOVERNANCE", "");
        vm.setEnv("MOOR_POOL_VERIFIER", vm.toString(address(new MockERC20())));
        DeployPool noSetter = new DeployPool();
        vm.expectRevert(abi.encodeWithSelector(DeployPool.TokenSetterRequired.selector, 8_453));
        noSetter.run();
        vm.setEnv("MOOR_POOL_VERIFIER", vm.toString(unsafeVerifier));
        DeployPool script = new DeployPool();
        vm.expectRevert(abi.encodeWithSelector(DeployPool.UnsafeVerifierOnlyOnTestChains.selector, 8_453));
        script.run();
        vm.setEnv("MOOR_POOL_VERIFIER", "");
        script = new DeployPool();
        vm.expectRevert(abi.encodeWithSelector(DeployPool.UnsafeVerifierOnlyOnTestChains.selector, 8_453));
        script.run();

        vm.setEnv("MOOR_POOL_CHAIN_ID", "1");
        script = new DeployPool();
        vm.expectRevert(abi.encodeWithSelector(DeployPool.WrongChain.selector, 1, 8_453));
        script.run();
        vm.setEnv("MOOR_POOL_TOKENS", "");
        vm.setEnv("MOOR_POOL_TOKEN_CAPS", "");
        vm.setEnv("MOOR_POOL_MAX_REFUND", "");
        vm.setEnv("MOOR_POOL_SWAP_ROUTER", "");
        vm.setEnv("MOOR_POOL_WRAPPED_NATIVE", "");
        vm.setEnv("MOOR_POOL_GOVERNANCE", "");
    }

    /// @dev Pure, so it does not touch the environment the other test sets. Addresses checked on 2026-12-15 (ADR-0037).
    function test_picksTheSanctionsOracleOfEachChain() public {
        DeployPool script = new DeployPool();
        address chainalysis = 0x40C57923924B5c5c5455c48D93317139ADDaC8fb;
        assertEq(address(script.sanctionsOracleFor(1)), chainalysis);
        assertEq(address(script.sanctionsOracleFor(42161)), chainalysis);
        assertEq(address(script.sanctionsOracleFor(10)), chainalysis);
        assertEq(address(script.sanctionsOracleFor(56)), chainalysis);
        assertEq(address(script.sanctionsOracleFor(8453)), 0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B);
        // Robinhood Chain, its testnet, Base Sepolia and the local chain have none.
        assertEq(address(script.sanctionsOracleFor(4663)), address(0));
        assertEq(address(script.sanctionsOracleFor(46630)), address(0));
        assertEq(address(script.sanctionsOracleFor(84532)), address(0));
        assertEq(address(script.sanctionsOracleFor(31337)), address(0));
    }
}
