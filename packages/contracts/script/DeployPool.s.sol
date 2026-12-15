// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {IJoinSplitVerifier} from "../src/interfaces/IJoinSplitVerifier.sol";
import {ISanctionsOracle} from "../src/interfaces/ISanctionsOracle.sol";
import {ISwapRouter02} from "../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../src/interfaces/IWETH9.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {IPoolManager, IUniswapV2Factory, IUniswapV3Factory} from "../src/interfaces/IUniswap.sol";
import {Governance} from "../src/governance/Governance.sol";
import {Pool} from "../src/pool/Pool.sol";
import {SwapAdapter} from "../src/pool/SwapAdapter.sol";
import {Vault} from "../src/pool/Vault.sol";
import {VaultFactory} from "../src/pool/VaultFactory.sol";
import {JoinSplitVerifier_UNSAFE_TEST_KEYS} from "../src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol";

/// @notice Deploys a chain's Pool behind an ERC-1967 proxy, with the Pool implementation, the Vault implementation
///         behind a beacon, the `VaultFactory` and, unless a router is given, the `SwapAdapter` behind its own proxy
///         (ADR-0047). Initializing the Pool has the factory deploy the native coin's vault and one per listed token;
///         any other token gets its vault on first use. Only the MOOR Governance contract can upgrade any of them
///         (ADR-0046): it owns the beacon and authorizes the proxies' upgrades. Pass one in `MOOR_POOL_GOVERNANCE`, or
///         leave it unset and the script deploys a new one with no token, which nobody can use to upgrade until its
///         token setter sets the token, once.
///         Every argument comes from the environment and is kept unless a passed governance vote upgrades the Pool,
///         so check them before broadcasting. No key is read here: pass the signer to forge (`--account`, `--ledger` or `--interactive`).
///         The verifier from the UNSAFE test keys is only deployed or accepted on a local Anvil chain (31337) or Base
///         Sepolia (84532): anyone can forge proofs against it.
///         Required environment variables:
///         MOOR_POOL_CHAIN_ID          chain id the arguments were prepared for; the script stops on any other chain
///         MOOR_POOL_NATIVE_CAP        largest single native-coin deposit, in wei
///         MOOR_POOL_MAX_RELAYER_FEE   largest relayer fee per transaction, in wei (nonzero; a sanity bound, keep it
///                                     gas-sized)
///         MOOR_POOL_WRAPPED_NATIVE    the chain's wrapped native coin (WETH9)
///         MOOR_SWAP_V2_FACTORY        the chain's Uniswap v2 factory          } read only when MOOR_POOL_SWAP_ROUTER
///         MOOR_SWAP_V3_FACTORY        the chain's Uniswap v3 factory          } is unset, to deploy the
///         MOOR_SWAP_V4_POOL_MANAGER   the chain's Uniswap v4 pool manager     } SwapAdapter
///         These addresses are per chain and must be checked on chain before each deployment (ADR-0030, ADR-0047);
///         this script only checks that they have code.
///         Optional:
///         MOOR_POOL_MAX_REFUND        largest refund per withdrawal, in wei (default 0.001 ether: gas money for a
///                                     fresh recipient; set 0 explicitly to turn refunds off)
///         MOOR_POOL_VERIFIER          deployed join-split verifier; unset deploys the UNSAFE test verifier
///         MOOR_POOL_SWAP_ROUTER       an already deployed router the vaults call instead of a new SwapAdapter
///         MOOR_POOL_TOKENS            comma-separated ERC-20 addresses that get a vault now, with a cap (default
///                                     none); every other token gets an uncapped vault on first use
///         MOOR_POOL_TOKEN_CAPS        comma-separated largest single deposit of each token, in its base units
///         MOOR_POOL_GOVERNANCE        deployed Governance contract; unset deploys a new one
///         MOOR_GOVERNANCE_TOKEN_SETTER  the one address that may set a new Governance's token, once; required for a
///                                     new Governance outside Anvil and Base Sepolia, where it defaults to the sender
contract DeployPool is Script {
    uint256 internal constant ANVIL_CHAIN_ID = 31_337;
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84_532;
    /// @notice Refunds are on in P1 with a small per-transaction cap.
    uint256 public constant DEFAULT_MAX_REFUND = 0.001 ether;

    error WrongChain(uint256 expected, uint256 actual);
    error UnsafeVerifierOnlyOnTestChains(uint256 chainId);
    error TokenSetterRequired(uint256 chainId);

    function run() external returns (Pool pool) {
        uint256 expectedChainId = vm.envUint("MOOR_POOL_CHAIN_ID");
        if (block.chainid != expectedChainId) revert WrongChain(expectedChainId, block.chainid);
        bool testChain = block.chainid == ANVIL_CHAIN_ID || block.chainid == BASE_SEPOLIA_CHAIN_ID;

        Pool.Config memory config = _configFromEnv();
        address verifier = address(config.verifier);
        bool unsafeVerifier = verifier == address(0) || _isUnsafe(verifier);
        if (unsafeVerifier && !testChain) revert UnsafeVerifierOnlyOnTestChains(block.chainid);

        address governance = vm.envOr("MOOR_POOL_GOVERNANCE", address(0));
        address tokenSetter = vm.envOr("MOOR_GOVERNANCE_TOKEN_SETTER", address(0));
        if (governance == address(0) && tokenSetter == address(0)) {
            if (!testChain) revert TokenSetterRequired(block.chainid);
            tokenSetter = msg.sender;
        }

        vm.startBroadcast();
        if (verifier == address(0)) config.verifier = new JoinSplitVerifier_UNSAFE_TEST_KEYS();
        if (governance == address(0)) governance = address(new Governance(tokenSetter));
        if (address(config.swapRouter) == address(0)) config.swapRouter = _deploySwapAdapter(config, governance);
        UpgradeableBeacon beacon = new UpgradeableBeacon(address(new Vault()), governance);
        VaultFactory factory = new VaultFactory(address(beacon));
        bytes memory init = abi.encodeCall(Pool.initialize, (config, factory, governance));
        pool = Pool(address(new ERC1967Proxy(address(new Pool()), init)));
        vm.stopBroadcast();
    }

    function _deploySwapAdapter(Pool.Config memory config, address governance) internal returns (ISwapRouter02) {
        bytes memory init = abi.encodeCall(
            SwapAdapter.initialize,
            (
                IUniswapV2Factory(vm.envAddress("MOOR_SWAP_V2_FACTORY")),
                IUniswapV3Factory(vm.envAddress("MOOR_SWAP_V3_FACTORY")),
                IPoolManager(vm.envAddress("MOOR_SWAP_V4_POOL_MANAGER")),
                config.wrappedNative,
                governance
            )
        );
        return ISwapRouter02(address(new ERC1967Proxy(address(new SwapAdapter()), init)));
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

    /// @dev The Pool's arguments; a zero verifier stands for "deploy the UNSAFE test verifier", a zero router for
    ///      "deploy a SwapAdapter".
    function _configFromEnv() internal view returns (Pool.Config memory) {
        return Pool.Config({
            verifier: IJoinSplitVerifier(vm.envOr("MOOR_POOL_VERIFIER", address(0))),
            nativeDepositCap: vm.envUint("MOOR_POOL_NATIVE_CAP"),
            tokens: vm.envOr("MOOR_POOL_TOKENS", ",", new address[](0)),
            tokenDepositCaps: vm.envOr("MOOR_POOL_TOKEN_CAPS", ",", new uint256[](0)),
            maxRelayerFee: vm.envUint("MOOR_POOL_MAX_RELAYER_FEE"),
            maxRefund: vm.envOr("MOOR_POOL_MAX_REFUND", DEFAULT_MAX_REFUND),
            swapRouter: ISwapRouter02(vm.envOr("MOOR_POOL_SWAP_ROUTER", address(0))),
            wrappedNative: IWETH9(vm.envAddress("MOOR_POOL_WRAPPED_NATIVE")),
            sanctionsOracle: sanctionsOracleFor(block.chainid)
        });
    }

    function _isUnsafe(address verifier) internal view returns (bool) {
        try JoinSplitVerifier_UNSAFE_TEST_KEYS(verifier).UNSAFE_TEST_KEYS() returns (bool unsafe) {
            return unsafe;
        } catch {
            return false;
        }
    }
}
