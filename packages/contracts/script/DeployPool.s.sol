// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {IJoinSplitVerifier} from "../src/interfaces/IJoinSplitVerifier.sol";
import {ISanctionsOracle} from "../src/interfaces/ISanctionsOracle.sol";
import {ISwapRouter02} from "../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../src/interfaces/IWETH9.sol";
import {Pool} from "../src/pool/Pool.sol";
import {JoinSplitVerifier_UNSAFE_TEST_KEYS} from "../src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol";

/// @notice Deploys a chain's Pool; its constructor deploys one Vault per asset and wires each to the Pool for good.
///         Every argument comes from the environment and is fixed for the life of the contracts, so check them before
///         broadcasting. No key is read here: pass the signer to forge (`--account`, `--ledger` or `--interactive`).
///         The verifier from the UNSAFE test keys is only deployed or accepted on a local Anvil chain (31337) or Base
///         Sepolia (84532): anyone can forge proofs against it.
///         Required environment variables:
///         MOOR_POOL_CHAIN_ID          chain id the arguments were prepared for; the script stops on any other chain
///         MOOR_POOL_NATIVE_CAP        largest single native-coin deposit, in wei
///         MOOR_POOL_MAX_RELAYER_FEE   largest relayer fee per transaction, in wei (nonzero; a sanity bound, keep it
///                                     gas-sized)
///         MOOR_POOL_SWAP_ROUTER       the chain's Uniswap SwapRouter02, the only router a Private Swap can call
///         MOOR_POOL_WRAPPED_NATIVE    the chain's wrapped native coin (WETH9)
///         The router and wrapped native coin addresses are per chain and must be checked on chain before each
///         deployment (ADR-0030); this script only checks that both have code.
///         Optional:
///         MOOR_POOL_MAX_REFUND        largest refund per withdrawal, in wei (default 0.001 ether: gas money for a
///                                     fresh recipient; set 0 explicitly to turn refunds off)
///         MOOR_POOL_VERIFIER          deployed join-split verifier; unset deploys the UNSAFE test verifier
///         MOOR_POOL_TOKENS            comma-separated ERC-20 addresses that get a vault (default none)
///         MOOR_POOL_TOKEN_CAPS        comma-separated largest single deposit of each token, in its base units
contract DeployPool is Script {
    uint256 internal constant ANVIL_CHAIN_ID = 31_337;
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    /// @notice Refunds are on in P1 with a small per-transaction cap.
    uint256 public constant DEFAULT_MAX_REFUND = 0.001 ether;

    error WrongChain(uint256 expected, uint256 actual);
    error UnsafeVerifierOnlyOnTestChains(uint256 chainId);

    function run() external returns (Pool pool) {
        uint256 expectedChainId = vm.envUint("MOOR_POOL_CHAIN_ID");
        if (block.chainid != expectedChainId) revert WrongChain(expectedChainId, block.chainid);

        uint256 nativeCap = vm.envUint("MOOR_POOL_NATIVE_CAP");
        uint256 maxRelayerFee = vm.envUint("MOOR_POOL_MAX_RELAYER_FEE");
        uint256 maxRefund = vm.envOr("MOOR_POOL_MAX_REFUND", DEFAULT_MAX_REFUND);
        ISwapRouter02 swapRouter = ISwapRouter02(vm.envAddress("MOOR_POOL_SWAP_ROUTER"));
        IWETH9 wrappedNative = IWETH9(vm.envAddress("MOOR_POOL_WRAPPED_NATIVE"));
        address[] memory tokens = vm.envOr("MOOR_POOL_TOKENS", ",", new address[](0));
        uint256[] memory caps = vm.envOr("MOOR_POOL_TOKEN_CAPS", ",", new uint256[](0));
        address verifier = vm.envOr("MOOR_POOL_VERIFIER", address(0));
        bool testChain = block.chainid == ANVIL_CHAIN_ID || block.chainid == BASE_SEPOLIA_CHAIN_ID;

        bool unsafeVerifier = verifier == address(0) || _isUnsafe(verifier);
        if (unsafeVerifier && !testChain) revert UnsafeVerifierOnlyOnTestChains(block.chainid);

        vm.startBroadcast();
        if (verifier == address(0)) verifier = address(new JoinSplitVerifier_UNSAFE_TEST_KEYS());
        pool = new Pool(
            IJoinSplitVerifier(verifier),
            nativeCap,
            tokens,
            caps,
            maxRelayerFee,
            maxRefund,
            swapRouter,
            wrappedNative,
            sanctionsOracleFor(block.chainid)
        );
        vm.stopBroadcast();
    }

    /// @notice The Chainalysis Sanctions Oracle a Pool on `chainId` screens deposits against (ADR-0037), checked with
    ///         eth_getCode on 2026-12-15; zero where none exists (Robinhood Chain, test chains), which checks nothing.
    function sanctionsOracleFor(uint256 chainId) public pure returns (ISanctionsOracle) {
        if (chainId == 1 || chainId == 42161 || chainId == 10 || chainId == 56) {
            return ISanctionsOracle(0x40C57923924B5c5c5455c48D93317139ADDaC8fb);
        }
        if (chainId == 8453) return ISanctionsOracle(0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B);
        return ISanctionsOracle(address(0));
    }

    function _isUnsafe(address verifier) internal view returns (bool) {
        try JoinSplitVerifier_UNSAFE_TEST_KEYS(verifier).UNSAFE_TEST_KEYS() returns (bool unsafe) {
            return unsafe;
        } catch {
            return false;
        }
    }
}
