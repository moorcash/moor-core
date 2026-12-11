// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AssetAllowlist} from "../src/AssetAllowlist.sol";
import {FeeScheduleRegistry} from "../src/FeeScheduleRegistry.sol";
import {RelayerRegistry} from "../src/RelayerRegistry.sol";
import {VerifierRegistry} from "../src/VerifierRegistry.sol";
import {Pool} from "../src/pool/Pool.sol";
import {Vault} from "../src/pool/Vault.sol";
import {JoinSplitVerifier_UNSAFE_TEST_KEYS} from "../src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol";
import {BareLedger} from "./mocks/LedgerHarnesses.sol";
import {MockERC20} from "./mocks/MockTokens.sol";
import {MockVerifier_NOT_SECURE} from "./mocks/MockVerifier_NOT_SECURE.sol";
import {MockSwapRouter02, MockWETH9} from "./mocks/PrivateSwapMocks.sol";
import {ISwapRouter02} from "../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../src/interfaces/IWETH9.sol";

/// @notice ADR-0002 and master spec Part II section 5: no contract here has an owner, admin, pause, freeze, seize,
///         withdraw-only switch, upgrade or recovery function, and nobody can move or freeze backed funds through
///         the ledger's external surface.
contract NoPrivilegedPowersTest is Test {
    address internal constant FEE_RECIPIENT = 0xAC5555B2d2A5774DE73595Aefac02DB2F0A0d74d;

    bytes32 internal constant V1 = "v1";
    bytes32 internal constant TRANSFER = "transfer";

    MockERC20 internal token;
    BareLedger internal ledger;
    AssetAllowlist internal allowlist;
    VerifierRegistry internal registry;
    FeeScheduleRegistry internal fees;
    RelayerRegistry internal relayers;
    Pool internal pool;
    Vault internal tokenVault;
    Vault internal nativeVault;
    address internal registrar = makeAddr("registrar");

    function setUp() public {
        token = new MockERC20();
        address depositor = makeAddr("depositor");
        token.mint(depositor, 1000);
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        vm.prank(depositor);
        token.approve(predicted, 1000);
        ledger = new BareLedger(address(token), depositor, 1000);

        address[] memory assets = new address[](1);
        assets[0] = address(token);
        allowlist = new AssetAllowlist(assets);

        VerifierRegistry.Entry[] memory initial = new VerifierRegistry.Entry[](1);
        initial[0] = VerifierRegistry.Entry(V1, TRANSFER, new MockVerifier_NOT_SECURE(V1, TRANSFER, true));
        registry = new VerifierRegistry(registrar, initial);
        fees = new FeeScheduleRegistry();
        relayers = new RelayerRegistry(address(token), 1, 7 days);

        address[] memory poolTokens = new address[](1);
        poolTokens[0] = address(token);
        uint256[] memory caps = new uint256[](1);
        caps[0] = 1000;
        pool = new Pool(
            new JoinSplitVerifier_UNSAFE_TEST_KEYS(),
            1 ether,
            poolTokens,
            caps,
            0.01 ether,
            0.01 ether,
            ISwapRouter02(address(new MockSwapRouter02())),
            IWETH9(address(new MockWETH9()))
        );
        tokenVault = pool.vaultOf(address(token));
        nativeVault = pool.nativeVault();
        // Fill both vaults the only way there is: as their pool.
        token.mint(depositor, 1000);
        vm.prank(depositor);
        token.approve(address(tokenVault), 1000);
        vm.startPrank(address(pool));
        tokenVault.depositToken(depositor, 1000);
        vm.deal(address(pool), 1 ether);
        nativeVault.depositNative{value: 1 ether}(depositor);
        // And some MOOR fees, which only a sweep to the fixed recipient can move.
        tokenVault.accrueFee(100);
        nativeVault.accrueFee(0.1 ether);
        vm.stopPrank();
    }

    function _adminCalls() internal view returns (bytes[] memory calls) {
        address t = address(token);
        address me = address(this);
        calls = new bytes[](33);
        calls[0] = abi.encodeWithSignature("owner()");
        calls[1] = abi.encodeWithSignature("admin()");
        calls[2] = abi.encodeWithSignature("transferOwnership(address)", me);
        calls[3] = abi.encodeWithSignature("renounceOwnership()");
        calls[4] = abi.encodeWithSignature("pause()");
        calls[5] = abi.encodeWithSignature("unpause()");
        calls[6] = abi.encodeWithSignature("paused()");
        calls[7] = abi.encodeWithSignature("freeze(address)", me);
        calls[8] = abi.encodeWithSignature("unfreeze(address)", me);
        calls[9] = abi.encodeWithSignature("setWithdrawOnly(bool)", true);
        calls[10] = abi.encodeWithSignature("withdrawOnly()");
        calls[11] = abi.encodeWithSignature("emergencyWithdraw(address,address,uint256)", t, me, 1);
        calls[12] = abi.encodeWithSignature("rescueTokens(address,address,uint256)", t, me, 1);
        calls[13] = abi.encodeWithSignature("sweep(address,address)", t, me);
        calls[14] = abi.encodeWithSignature("seize(address,address,uint256)", t, me, 1);
        calls[15] = abi.encodeWithSignature("upgradeTo(address)", me);
        calls[16] = abi.encodeWithSignature("upgradeToAndCall(address,bytes)", me, "");
        calls[17] = abi.encodeWithSignature("grantRole(bytes32,address)", bytes32(0), me);
        calls[18] = abi.encodeWithSignature("setFee(uint8,uint16)", uint8(0), uint16(0));
        calls[19] = abi.encodeWithSignature("addAsset(address)", me);
        calls[20] = abi.encodeWithSignature("removeAsset(address)", t);
        calls[21] = abi.encodeWithSignature("setAllowed(address,bool)", t, false);
        calls[22] = abi.encodeWithSignature("removeVerifier(bytes32,bytes32)", V1, TRANSFER);
        calls[23] = abi.encodeWithSignature("setVerifier(bytes32,bytes32,address)", V1, TRANSFER, me);
        calls[24] = abi.encodeWithSignature("setRegistrar(address)", me);
        calls[25] = abi.encodeWithSignature("selfDestruct()");
        calls[26] = abi.encodeWithSignature("slash(address,uint256)", me, 1);
        calls[27] = abi.encodeWithSignature("setMinStake(uint256)", 1);
        calls[28] = abi.encodeWithSignature("setUnstakeDelay(uint64)", uint64(1));
        calls[29] = abi.encodeWithSignature("setMaxRelayerFee(uint256)", 1);
        calls[30] = abi.encodeWithSignature("setMaxRefund(uint256)", 1);
        calls[31] = abi.encodeWithSignature("setSwapRouter(address)", me);
        calls[32] = abi.encodeWithSignature("setWrappedNative(address)", me);
    }

    function _targets() internal view returns (address[8] memory) {
        return [
            address(ledger),
            address(allowlist),
            address(registry),
            address(fees),
            address(relayers),
            address(pool),
            address(tokenVault),
            address(nativeVault)
        ];
    }

    function test_noContractExposesAdminFunctions() public {
        bytes[] memory calls = _adminCalls();
        address[8] memory targets = _targets();
        for (uint256 i; i < targets.length; ++i) {
            for (uint256 j; j < calls.length; ++j) {
                (bool ok,) = targets[i].call(calls[j]);
                assertFalse(ok, "admin-style selector must not exist");
                vm.prank(registrar);
                (ok,) = targets[i].call(calls[j]);
                assertFalse(ok, "not even the registrar has admin powers");
            }
        }
    }

    function test_noContractAcceptsEther() public {
        address[8] memory targets = _targets();
        for (uint256 i; i < targets.length; ++i) {
            (bool ok,) = targets[i].call{value: 1}("");
            assertFalse(ok);
        }
    }

    /// @dev Any caller, any calldata: the ledger's balance and counters do not move.
    function testFuzz_arbitraryCallsCannotMoveOrFreezeLedgerFunds(address caller, bytes calldata data) public {
        uint256 balanceBefore = token.balanceOf(address(ledger));
        uint256 backedBefore = ledger.backed(ledger.HOME_CHAIN_ID(), address(token));
        vm.prank(caller);
        (bool ok,) = address(ledger).call(data);
        ok;
        assertEq(token.balanceOf(address(ledger)), balanceBefore);
        assertEq(ledger.backed(ledger.HOME_CHAIN_ID(), address(token)), backedBefore);
        assertEq(ledger.claims(ledger.HOME_CHAIN_ID(), address(token)), 0);
    }

    /// @dev Any caller other than the registrar, any calldata: registry entries and allowlist do not change.
    function testFuzz_arbitraryCallsCannotChangeRegistryOrAllowlist(address caller, bytes calldata data) public {
        vm.assume(caller != registrar);
        address verifierBefore = address(registry.verifierOf(V1, TRANSFER));
        vm.startPrank(caller);
        (bool ok,) = address(registry).call(data);
        (ok,) = address(allowlist).call(data);
        ok;
        vm.stopPrank();
        assertEq(registry.entryCount(), 1);
        assertEq(address(registry.verifierOf(V1, TRANSFER)), verifierBefore);
        assertEq(allowlist.assetCount(), 1);
        assertTrue(allowlist.isAllowed(address(token)));
    }

    /// @dev Any caller but the pool, any calldata, against the pool and both vaults: no backing counter, root or leaf
    ///      count moves, and the only funds that can move are accrued fees, to the fixed fee recipient. Only a valid
    ///      proof through `Pool.transact` moves user funds.
    function testFuzz_arbitraryCallsCannotMovePoolOrVaultFunds(address caller, bytes calldata data) public {
        vm.assume(caller != address(pool) && caller != FEE_RECIPIENT);
        uint256 rootBefore = pool.currentRoot();
        vm.deal(caller, 1 ether);
        vm.startPrank(caller);
        (bool ok,) = address(pool).call(data);
        (ok,) = address(tokenVault).call(data);
        (ok,) = address(nativeVault).call{value: 1}(data);
        ok;
        vm.stopPrank();
        assertEq(tokenVault.backed(), 900);
        assertEq(nativeVault.backed(), 0.9 ether);
        assertEq(token.balanceOf(address(tokenVault)), 900 + tokenVault.accruedFees());
        assertEq(address(nativeVault).balance, 0.9 ether + nativeVault.accruedFees());
        assertEq(tokenVault.accruedFees() + token.balanceOf(FEE_RECIPIENT), 100);
        assertEq(nativeVault.accruedFees() + FEE_RECIPIENT.balance, 0.1 ether);
        assertEq(pool.currentRoot(), rootBefore);
        assertEq(pool.maxRelayerFee(), 0.01 ether);
        assertEq(pool.maxRefund(), 0.01 ether);
        assertEq(pool.nextLeafIndex(), 0);
    }

    /// @dev The vault functions themselves, called directly by anyone but the pool, revert.
    function testFuzz_onlyThePoolCanCallAVault(address caller, address to, uint256 amount) public {
        vm.assume(caller != address(pool));
        vm.startPrank(caller);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, caller));
        tokenVault.pay(to, amount);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, caller));
        nativeVault.pay(to, amount);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, caller));
        tokenVault.depositToken(to, amount);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, caller));
        tokenVault.accrueFee(amount);
        vm.expectRevert(abi.encodeWithSelector(Vault.NotPool.selector, caller));
        nativeVault.accrueFee(amount);
        vm.stopPrank();
    }

    /// @dev The sweep is the vault's one function anyone may call. It takes no argument, so no caller picks the
    ///      amount or the destination: it sends exactly the accrued fees to the fixed recipient and leaves `backed`.
    function testFuzz_sweepHasNoDiscretion(address caller) public {
        vm.assume(caller != FEE_RECIPIENT && caller != address(tokenVault) && caller != address(nativeVault));
        uint256 callerTokens = token.balanceOf(caller);
        uint256 callerEth = caller.balance;
        vm.startPrank(caller);
        assertEq(tokenVault.sweepFees(), 100);
        assertEq(nativeVault.sweepFees(), 0.1 ether);
        vm.stopPrank();
        assertEq(token.balanceOf(FEE_RECIPIENT), 100);
        assertEq(FEE_RECIPIENT.balance, 0.1 ether);
        assertEq(token.balanceOf(caller), callerTokens);
        assertEq(caller.balance, callerEth);
        assertEq(tokenVault.backed(), 900);
        assertEq(nativeVault.backed(), 0.9 ether);
        assertEq(Vault.sweepFees.selector, bytes4(keccak256("sweepFees()")));
    }
}
