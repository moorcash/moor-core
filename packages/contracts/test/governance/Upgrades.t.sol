// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {Governance} from "../../src/governance/Governance.sol";
import {GovernedUpgradeable} from "../../src/governance/GovernedUpgradeable.sol";
import {IGovernanceToken} from "../../src/interfaces/IGovernanceToken.sol";
import {IUniswapV3PoolOracle} from "../../src/interfaces/IUniswapV3PoolOracle.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {RelayRouter} from "../../src/RelayRouter.sol";
import {RelayerRegistry} from "../../src/RelayerRegistry.sol";
import {
    MockGovernanceToken,
    NotUpgradeable,
    PoolV2,
    RelayerRegistryV2,
    RelayRouterV2,
    VaultV2
} from "../mocks/GovernanceMocks.sol";
import {MockPriceOracle} from "../mocks/RelayMocks.sol";
import {PoolFixtureTest} from "../pool/PoolFixtureTest.sol";

/// @notice ADR-0046 G1: every proxy upgrades only through a passed, timelocked governance proposal, keeps its state
///         and keeps proving against the same domain; nobody else can upgrade or initialize anything.
contract UpgradesTest is PoolFixtureTest {
    MockGovernanceToken internal moor;
    address internal voter = makeAddr("voter");

    function setUp() public override {
        super.setUp();
        moor = new MockGovernanceToken();
        moor.mintSupply(voter, 1_000_000e18);
        governance.setToken(IGovernanceToken(address(moor)));
        vm.startPrank(voter);
        moor.approve(address(governance), type(uint256).max);
        governance.lock(200_000e18);
        vm.stopPrank();
    }

    function test_governanceIsTheOnlyUpgraderOfThePoolAndItsVaults() public view {
        assertEq(pool.governance(), address(governance));
        assertEq(vaultBeacon.owner(), address(governance));
        assertEq(address(pool.vaultFactory()), address(vaultFactory));
        address[3] memory vaults = [address(nativeVault), address(usdcVault), address(daiVault)];
        for (uint256 i; i < vaults.length; ++i) {
            assertEq(_beacon(vaults[i]), address(vaultBeacon));
        }
    }

    function testFuzz_nobodyElseCanUpgrade(address caller) public {
        vm.assume(caller != address(governance));
        address next = address(new PoolV2());
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(GovernedUpgradeable.NotGovernance.selector, caller));
        UUPSUpgradeable(address(pool)).upgradeToAndCall(next, "");

        address vaultV2 = address(new VaultV2());
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
        vaultBeacon.upgradeTo(vaultV2);
        // A vault has no upgrade function of its own: only its beacon decides its code.
        vm.prank(caller);
        vm.expectRevert();
        UUPSUpgradeable(address(usdcVault)).upgradeToAndCall(vaultV2, "");
    }

    function test_implementationsAndProxiesCannotBeInitializedAgain() public {
        Pool.Config memory config;
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        poolImplementation.initialize(config, vaultFactory, address(this));
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        pool.initialize(config, vaultFactory, address(this));
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        vaultImplementation.initialize(address(this), address(0), 1, ISwapRouter02(address(0)), IWETH9(address(0)));
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        nativeVault.initialize(address(this), address(0), 1, ISwapRouter02(address(0)), IWETH9(address(0)));
        RelayerRegistry.BurnConfig memory burn;
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        registryImplementation.initialize(address(moor), 1, 1 days, burn, address(0), address(this));
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        routerImplementation.initialize(
            RelayerRegistry(address(0)), IUniswapV3PoolOracle(address(0)), address(0), address(0), 0, 0, address(this)
        );
    }

    function test_initializationNeedsAGovernanceContract() public {
        Pool.Config memory config = Pool.Config(
            verifier, 1, new address[](0), new uint256[](0), 1, 0, _swapRouter(), _wrappedNative(), NO_ORACLE
        );
        address notAContract = makeAddr("no code");
        vm.expectRevert(abi.encodeWithSelector(GovernedUpgradeable.InvalidGovernance.selector, notAContract));
        _deployPoolWithGovernance(config, notAContract);
    }

    /// @dev Half the P1 flow, an upgrade of the Pool and every vault by a passed proposal, then the rest of the flow
    ///      with the old proofs: state, balances and the domain survive the upgrade.
    function test_aPassedProposalUpgradesThePoolAndVaultsAndKeepsTheirState() public {
        _submitUpTo(3);
        uint256 root = pool.currentRoot();
        uint256 leaves = pool.nextLeafIndex();
        uint256 domain = pool.domain();
        uint256 usdcBacked = usdcVault.backed();
        uint256 nativeBacked = nativeVault.backed();

        address poolV2 = address(new PoolV2());
        address vaultV2 = address(new VaultV2());
        address[] memory targets = new address[](2);
        bytes[] memory calls = new bytes[](2);
        targets[0] = address(pool);
        calls[0] = abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (poolV2, ""));
        // One call moves every vault, however many tokens have one.
        targets[1] = address(vaultBeacon);
        calls[1] = abi.encodeCall(UpgradeableBeacon.upgradeTo, (vaultV2));
        _pass(targets, calls);

        assertEq(PoolV2(address(pool)).version(), 2);
        assertEq(VaultV2(payable(address(usdcVault))).version(), 2);
        assertEq(VaultV2(payable(address(nativeVault))).version(), 2);
        assertEq(_implementation(address(pool)), poolV2);
        assertEq(vaultBeacon.implementation(), vaultV2);
        assertEq(pool.currentRoot(), root);
        assertEq(pool.nextLeafIndex(), leaves);
        assertEq(pool.domain(), domain);
        assertEq(usdcVault.backed(), usdcBacked);
        assertEq(nativeVault.backed(), nativeBacked);
        assertEq(pool.governance(), address(governance));

        for (uint256 i = 3; i < FIXTURE_COUNT; ++i) {
            _submit(i);
        }
        assertEq(pool.currentRoot(), _load(FIXTURE_COUNT - 1).rootAfter);
    }

    /// @dev A swap pays its output into the native vault through WETH9's 2,300 gas stipend; behind the beacon proxy
    ///      the vault's `receive` must still fit, before and after an upgrade.
    function test_theNativeVaultStillUnwrapsSwapOutputAfterAnUpgrade() public {
        address vaultV2 = address(new VaultV2());
        address[] memory targets = new address[](1);
        bytes[] memory calls = new bytes[](1);
        targets[0] = address(vaultBeacon);
        calls[0] = abi.encodeCall(UpgradeableBeacon.upgradeTo, (vaultV2));
        _pass(targets, calls);

        _submitUpTo(SWAP_SETUP);
        uint256 nativeBefore = address(nativeVault).balance;
        _submitSwap(_loadSwap(SWAP_USDC_ETH));
        assertGt(address(nativeVault).balance, nativeBefore);
    }

    function test_anUpgradeToANonUupsContractIsRefused() public {
        address[] memory targets = new address[](1);
        bytes[] memory calls = new bytes[](1);
        targets[0] = address(pool);
        calls[0] = abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (address(new NotUpgradeable()), ""));
        uint256 id = _proposeAndVote(targets, calls);
        vm.warp(governance.proposal(id).executableAt);
        vm.expectRevert();
        governance.execute(id, targets, calls);
        assertEq(_implementation(address(pool)), address(poolImplementation));
    }

    function test_theRegistryAndRouterUpgradeThroughGovernance() public {
        MockPriceOracle oracle = new MockPriceOracle(address(moor), wethAddress);
        RelayerRegistry registry = _newRegistry(
            address(moor),
            1,
            7 days,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(oracle)), wethAddress, 2_000, 30 minutes)
        );
        RelayRouter relayRouter = RelayRouter(payable(registry.router()));
        assertEq(registry.governance(), address(governance));
        assertEq(relayRouter.governance(), address(governance));
        assertEq(address(relayRouter.registry()), address(registry));

        vm.prank(voter);
        moor.approve(address(registry), 10e18);
        vm.prank(voter);
        registry.register("https://relay.example.org", 10e18);

        address[] memory targets = new address[](2);
        bytes[] memory calls = new bytes[](2);
        targets[0] = address(registry);
        calls[0] = abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (address(new RelayerRegistryV2()), ""));
        targets[1] = address(relayRouter);
        calls[1] = abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (address(new RelayRouterV2()), ""));
        _pass(targets, calls);

        assertEq(RelayerRegistryV2(address(registry)).version(), 2);
        assertEq(RelayRouterV2(payable(address(relayRouter))).version(), 2);
        assertEq(registry.relayerInfo(voter).staked, 10e18);
        assertEq(registry.router(), address(relayRouter));
        assertEq(relayRouter.burnBps(), 2_000);
    }

    /// @dev The ERC-7201 constants: each namespace's first field sits at
    ///      keccak256(abi.encode(uint256(keccak256(id)) - 1)) & ~0xff.
    function test_storageNamespacesFollowErc7201() public view {
        assertEq(_load(address(pool), "moor.storage.Governed", 0), bytes32(uint256(uint160(address(governance)))));
        assertEq(_load(address(pool), "moor.storage.Pool", 0), bytes32(uint256(uint160(address(verifier)))));
        assertEq(_load(address(usdcVault), "moor.storage.Vault", 0), bytes32(uint256(uint160(address(pool)))));
        assertEq(_load(address(usdcVault), "moor.storage.Vault", 1), bytes32(uint256(uint160(usdcAddress))));
    }

    function test_registryAndRouterNamespacesFollowErc7201() public {
        MockPriceOracle oracle = new MockPriceOracle(address(moor), wethAddress);
        RelayerRegistry registry = _newRegistry(
            address(moor),
            7,
            7 days,
            RelayerRegistry.BurnConfig(IUniswapV3PoolOracle(address(oracle)), wethAddress, 2_000, 30 minutes)
        );
        assertEq(_load(address(registry), "moor.storage.RelayerRegistry", 0), bytes32(uint256(uint160(address(moor)))));
        assertEq(_load(address(registry), "moor.storage.RelayerRegistry", 1), bytes32(uint256(7)));
        assertEq(_load(registry.router(), "moor.storage.RelayRouter", 0), bytes32(uint256(uint160(address(registry)))));
    }

    function _pass(address[] memory targets, bytes[] memory calls) internal {
        uint256 id = _proposeAndVote(targets, calls);
        vm.warp(governance.proposal(id).executableAt);
        governance.execute(id, targets, calls);
    }

    function _proposeAndVote(address[] memory targets, bytes[] memory calls) internal returns (uint256 id) {
        vm.startPrank(voter);
        id = governance.propose(targets, calls, "upgrade");
        governance.castVote(id, true);
        vm.stopPrank();
        // The fixtures' deadlines are far in the future, so moving the clock 21 days leaves them valid.
        assertEq(uint8(governance.state(id)), uint8(Governance.ProposalState.Active));
    }

    function _deployPoolWithGovernance(Pool.Config memory config, address governance_) internal returns (Pool) {
        bytes memory init = abi.encodeCall(Pool.initialize, (config, vaultFactory, governance_));
        return Pool(address(new ERC1967Proxy(address(poolImplementation), init)));
    }

    function _beacon(address proxy) internal view returns (address) {
        return address(uint160(uint256(vm.load(proxy, ERC1967Utils.BEACON_SLOT))));
    }

    function _implementation(address proxy) internal view returns (address) {
        return address(uint160(uint256(vm.load(proxy, ERC1967Utils.IMPLEMENTATION_SLOT))));
    }

    function _load(address target, string memory id, uint256 offset) internal view returns (bytes32) {
        bytes32 base = keccak256(abi.encode(uint256(keccak256(bytes(id))) - 1)) & ~bytes32(uint256(0xff));
        return vm.load(target, bytes32(uint256(base) + offset));
    }
}
