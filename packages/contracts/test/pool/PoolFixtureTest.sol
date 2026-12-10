// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IJoinSplitVerifier} from "../../src/interfaces/IJoinSplitVerifier.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {JoinSplitVerifier_UNSAFE_TEST_KEYS} from "../../src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol";
import {MockERC20} from "../mocks/MockTokens.sol";

/// @notice Loads the real proofs of `test/fixtures/pool-transactions.json` (UNSAFE test keys, written by
///         the `sol:fixtures` script of packages/circuits) and deploys a fresh Pool where they were proved: the
///         fixture's chain id and pool address, with the USDC stand-in at the fixture's token address.
abstract contract PoolFixtureTest is Test {
    using stdJson for string;

    struct Fixture {
        string name;
        address sender;
        uint256 value;
        Pool.Transaction txn;
        Pool.ExtData ext;
        bytes[3] ciphertexts;
        uint256[] publicSignals;
        uint256 firstLeafIndex;
        uint256 rootAfter;
    }

    uint256 internal constant DEPOSIT_USDC = 0;
    uint256 internal constant DEPOSIT_ETH = 1;
    uint256 internal constant RELAYED_SEND = 2;
    uint256 internal constant SELF_ETH_WITHDRAWAL = 3;
    uint256 internal constant RELAYED_USDC_WITHDRAWAL = 4;
    uint256 internal constant RELAYED_ETH_WITHDRAWAL = 5;
    uint256 internal constant FIXTURE_COUNT = 6;
    uint256 internal constant PUBLIC_INPUTS = 15;

    uint256 internal constant USDC_CAP = 10_000e6;
    uint256 internal constant NATIVE_CAP = 10 ether;
    uint256 internal constant MAX_RELAYER_FEE = 0.01 ether;
    uint256 internal constant MAX_REFUND = 0.001 ether;

    string internal json;
    uint256 internal chainId;
    address internal poolAddress;
    address internal usdcAddress;
    address internal alice;
    address internal relayer;
    address internal recipient;

    IJoinSplitVerifier internal verifier;
    /// @dev State before the token and pool exist, so a test can deploy them again at the same addresses.
    uint256 internal beforeDeployment;
    Pool internal pool;
    MockERC20 internal usdc;
    Vault internal usdcVault;
    Vault internal nativeVault;

    function setUp() public virtual {
        json = vm.readFile("test/fixtures/pool-transactions.json");
        chainId = json.readUint(".chainId");
        poolAddress = json.readAddress(".pool");
        usdcAddress = json.readAddress(".usdc");
        alice = json.readAddress(".alice");
        relayer = json.readAddress(".relayer");
        recipient = json.readAddress(".recipient");

        vm.chainId(chainId);
        verifier = new JoinSplitVerifier_UNSAFE_TEST_KEYS();
        beforeDeployment = vm.snapshotState();
        _deployToken("MockTokens.sol:MockERC20");
        _deployPool(poolAddress, USDC_CAP, NATIVE_CAP);
        _fundAlice();
    }

    /// @dev A fresh token (of `artifact`) and Pool at the fixture addresses, with other caps.
    function _redeploy(string memory artifact, uint256 usdcCap, uint256 nativeCap) internal {
        vm.revertToState(beforeDeployment);
        beforeDeployment = vm.snapshotState();
        _deployToken(artifact);
        _deployPool(poolAddress, usdcCap, nativeCap);
        _fundAlice();
    }

    function _deployToken(string memory artifact) internal {
        deployCodeTo(artifact, usdcAddress);
        usdc = MockERC20(usdcAddress);
    }

    function _deployPool(address at, uint256 usdcCap, uint256 nativeCap) internal {
        address[] memory tokens = new address[](1);
        tokens[0] = usdcAddress;
        uint256[] memory caps = new uint256[](1);
        caps[0] = usdcCap;
        deployCodeTo("Pool.sol:Pool", abi.encode(verifier, nativeCap, tokens, caps, MAX_RELAYER_FEE, MAX_REFUND), at);
        pool = Pool(at);
        usdcVault = pool.vaultOf(usdcAddress);
        nativeVault = pool.nativeVault();
    }

    function _fundAlice() internal {
        usdc.mint(alice, 5_000e6);
        vm.prank(alice);
        usdc.approve(address(usdcVault), type(uint256).max);
        vm.deal(alice, 5 ether);
    }

    function _load(uint256 i) internal view returns (Fixture memory f) {
        string memory key = string.concat(".transactions[", vm.toString(i), "]");
        f.name = json.readString(string.concat(key, ".name"));
        f.sender = json.readAddress(string.concat(key, ".sender"));
        f.value = vm.parseUint(json.readString(string.concat(key, ".value")));
        f.txn.proof = json.readBytes(string.concat(key, ".proof"));
        f.txn.root = json.readUint(string.concat(key, ".root"));
        uint256[] memory nullifiers = json.readUintArray(string.concat(key, ".nullifiers"));
        uint256[] memory commitments = json.readUintArray(string.concat(key, ".commitments"));
        bytes[] memory ciphertexts = json.readBytesArray(string.concat(key, ".ciphertexts"));
        for (uint256 j; j < 3; ++j) {
            f.txn.nullifiers[j] = nullifiers[j];
            f.txn.commitments[j] = commitments[j];
            f.ciphertexts[j] = ciphertexts[j];
        }
        f.ext = _loadExt(string.concat(key, ".extData"));
        f.publicSignals = json.readUintArray(string.concat(key, ".publicSignals"));
        f.firstLeafIndex = json.readUint(string.concat(key, ".firstLeafIndex"));
        f.rootAfter = json.readUint(string.concat(key, ".rootAfter"));
    }

    function _loadExt(string memory key) internal view returns (Pool.ExtData memory ext) {
        ext.recipient = json.readAddress(string.concat(key, ".recipient"));
        ext.relayer = json.readAddress(string.concat(key, ".relayer"));
        ext.extAmount = vm.parseInt(json.readString(string.concat(key, ".extAmount")));
        ext.relayerFee = vm.parseUint(json.readString(string.concat(key, ".relayerFee")));
        ext.refund = vm.parseUint(json.readString(string.concat(key, ".refund")));
        ext.moorFee = vm.parseUint(json.readString(string.concat(key, ".moorFee")));
        ext.feeLaneMoorFee = vm.parseUint(json.readString(string.concat(key, ".feeLaneMoorFee")));
        ext.deadline = vm.parseUint(json.readString(string.concat(key, ".deadline")));
        ext.token = json.readAddress(string.concat(key, ".token"));
        bytes32[] memory hashes = json.readBytes32Array(string.concat(key, ".ciphertextHashes"));
        for (uint256 j; j < 3; ++j) {
            ext.ciphertextHashes[j] = hashes[j];
        }
    }

    function _submit(Fixture memory f) internal {
        vm.prank(f.sender);
        pool.transact{value: f.value}(f.txn, f.ext, f.ciphertexts);
    }

    function _submit(uint256 i) internal {
        _submit(_load(i));
    }

    function _submitUpTo(uint256 count) internal {
        for (uint256 i; i < count; ++i) {
            _submit(i);
        }
    }

    function _expectRevert(Fixture memory f, bytes memory reason) internal {
        vm.deal(f.sender, f.sender.balance + f.value);
        vm.prank(f.sender);
        vm.expectRevert(reason);
        pool.transact{value: f.value}(f.txn, f.ext, f.ciphertexts);
    }

    function _inputs(uint256[] memory signals) internal pure returns (uint256[PUBLIC_INPUTS] memory inputs) {
        for (uint256 j; j < PUBLIC_INPUTS; ++j) {
            inputs[j] = signals[j];
        }
    }
}
