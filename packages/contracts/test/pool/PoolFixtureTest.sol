// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IJoinSplitVerifier} from "../../src/interfaces/IJoinSplitVerifier.sol";
import {ISanctionsOracle} from "../../src/interfaces/ISanctionsOracle.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {JoinSplitVerifier_UNSAFE_TEST_KEYS} from "../../src/verifiers/JoinSplitVerifier_UNSAFE_TEST_KEYS.sol";
import {MockERC20} from "../mocks/MockTokens.sol";
import {MockSwapRouter02, MockWETH9} from "../mocks/PrivateSwapMocks.sol";
import {Proxies} from "../helpers/Proxies.sol";

/// @notice Loads the real proofs of `test/fixtures/pool-transactions.json` (UNSAFE test keys, written by
///         the `sol:fixtures` script of packages/circuits) and deploys a fresh Pool where they were proved: the
///         fixture's chain id and pool address, with the USDC and DAI stand-ins and the WETH9 mock at the fixture's
///         token addresses (swap paths name them). The mock router is pre-funded and quotes the fixture's reference
///         rates, so each swap fixture pays its `referenceAmountOut` unless a test changes the rate.
abstract contract PoolFixtureTest is Test, Proxies {
    using stdJson for string;

    struct Fixture {
        string name;
        address sender;
        uint256 value;
        Pool.Transaction txn;
        Pool.ExtData ext;
        bytes[5] ciphertexts;
        uint256[] publicSignals;
        uint256 firstLeafIndex;
        uint256 rootAfter;
    }

    struct SwapFixture {
        Fixture f;
        Pool.SwapData data;
        bytes surplusCiphertext;
        uint256 referenceAmountOut;
        uint256 surplusCommitment;
    }

    uint256 internal constant DEPOSIT_USDC = 0;
    uint256 internal constant DEPOSIT_ETH = 1;
    uint256 internal constant RELAYED_SEND = 2;
    uint256 internal constant SELF_ETH_WITHDRAWAL = 3;
    uint256 internal constant RELAYED_USDC_WITHDRAWAL = 4;
    uint256 internal constant RELAYED_ETH_WITHDRAWAL = 5;
    /// @dev The P1 flow: the six transactions above.
    uint256 internal constant FIXTURE_COUNT = 6;
    uint256 internal constant DEPOSIT_USDC_SPLIT = 6;
    uint256 internal constant DEPOSIT_ETH_SPLIT = 7;
    /// @dev Every swap fixture was proved against the root after the first eight transactions and spends only their
    ///      notes, so after `_submitUpTo(SWAP_SETUP)` the swaps can be submitted in any order.
    uint256 internal constant SWAP_SETUP = 8;
    uint256 internal constant SWAP_USDC_DAI = 8;
    uint256 internal constant SWAP_ETH_USDC = 9;
    uint256 internal constant SWAP_USDC_ETH = 10;
    uint256 internal constant SWAP_MULTI_HOP = 11;
    uint256 internal constant OUTPUTS = 5;
    uint256 internal constant PUBLIC_INPUTS = 20;

    /// @dev Each fixture deposit sends E and credits its notes E - depositFee(E): exactly 1,000 USDC or 1 ETH.
    uint256 internal constant USDC_DEPOSIT = 1_001_502_253;
    uint256 internal constant USDC_DEPOSIT_FEE = 1_502_253;
    uint256 internal constant ETH_DEPOSIT = 1_001_502_253_380_070_105;
    uint256 internal constant ETH_DEPOSIT_FEE = 1_502_253_380_070_105;

    uint256 internal constant USDC_CAP = 10_000e6;
    uint256 internal constant NATIVE_CAP = 10 ether;
    /// @dev Far below the swaps' DAI output: a swap's output is not a deposit and is not capped (ADR-0030 P7).
    uint256 internal constant DAI_CAP = 1e18;
    uint256 internal constant MAX_RELAYER_FEE = 0.01 ether;
    uint256 internal constant MAX_REFUND = 0.001 ether;
    ISanctionsOracle internal constant NO_ORACLE = ISanctionsOracle(address(0));

    string internal json;
    uint256 internal chainId;
    address internal poolAddress;
    address internal usdcAddress;
    address internal daiAddress;
    address internal wethAddress;
    address internal alice;
    address internal relayer;
    address internal recipient;

    IJoinSplitVerifier internal verifier;
    /// @dev State before the token and pool exist, so a test can deploy them again at the same addresses.
    uint256 internal beforeDeployment;
    Pool internal pool;
    MockERC20 internal usdc;
    MockERC20 internal dai;
    MockWETH9 internal weth;
    MockSwapRouter02 internal router;
    /// @dev The sanctions oracle the next `_deployPool` uses; none unless a test sets one (ADR-0037).
    ISanctionsOracle internal sanctionsOracle;
    Vault internal usdcVault;
    Vault internal daiVault;
    Vault internal nativeVault;

    function setUp() public virtual {
        json = vm.readFile("test/fixtures/pool-transactions.json");
        chainId = json.readUint(".chainId");
        poolAddress = json.readAddress(".pool");
        usdcAddress = json.readAddress(".usdc");
        daiAddress = json.readAddress(".dai");
        wethAddress = json.readAddress(".weth");
        alice = json.readAddress(".alice");
        relayer = json.readAddress(".relayer");
        recipient = json.readAddress(".recipient");

        vm.chainId(chainId);
        verifier = new JoinSplitVerifier_UNSAFE_TEST_KEYS();
        beforeDeployment = vm.snapshotState();
        _deployToken("MockTokens.sol:MockERC20");
        _deploySwapSide();
        _deployPool(poolAddress, USDC_CAP, NATIVE_CAP);
        _fundAlice();
    }

    /// @dev A fresh token (of `artifact`) and Pool at the fixture addresses, with other caps.
    function _redeploy(string memory artifact, uint256 usdcCap, uint256 nativeCap) internal {
        vm.revertToState(beforeDeployment);
        beforeDeployment = vm.snapshotState();
        _deployToken(artifact);
        _deploySwapSide();
        _deployPool(poolAddress, usdcCap, nativeCap);
        _fundAlice();
    }

    function _deployToken(string memory artifact) internal {
        deployCodeTo(artifact, usdcAddress);
        usdc = MockERC20(usdcAddress);
    }

    /// @dev DAI and WETH at the fixture addresses, and a router funded in every output token at the fixture's
    ///      reference rates: 1 USDC = 1 DAI, 1 ETH = 2,000 USDC.
    function _deploySwapSide() internal {
        deployCodeTo("MockTokens.sol:MockERC20", daiAddress);
        dai = MockERC20(daiAddress);
        deployCodeTo("PrivateSwapMocks.sol:MockWETH9", wethAddress);
        weth = MockWETH9(payable(wethAddress));
        router = new MockSwapRouter02();
        router.setWrappedNative(wethAddress);
        router.setRate(usdcAddress, daiAddress, 1e12, 1);
        router.setRate(wethAddress, usdcAddress, 2_000e6, 1e18);
        router.setRate(usdcAddress, wethAddress, 1e18, 2_000e6);
        dai.mint(address(router), 1_000_000e18);
        usdc.mint(address(router), 1_000_000e6);
        vm.deal(address(this), 100 ether);
        weth.deposit{value: 100 ether}();
        weth.transfer(address(router), 100 ether);
    }

    function _swapRouter() internal view returns (ISwapRouter02) {
        return ISwapRouter02(address(router));
    }

    function _wrappedNative() internal view returns (IWETH9) {
        return IWETH9(address(weth));
    }

    function _deployPool(address at, uint256 usdcCap, uint256 nativeCap) internal {
        address[] memory tokens = new address[](2);
        tokens[0] = usdcAddress;
        tokens[1] = daiAddress;
        uint256[] memory caps = new uint256[](2);
        caps[0] = usdcCap;
        caps[1] = DAI_CAP;
        _deployPoolListing(at, tokens, caps, nativeCap);
    }

    /// @dev A Pool at `at` with vaults only for the native coin and `tokens`; others get theirs on first use.
    function _deployPoolListing(address at, address[] memory tokens, uint256[] memory caps, uint256 nativeCap)
        internal
    {
        Pool.Config memory config = Pool.Config(
            verifier,
            nativeCap,
            tokens,
            caps,
            MAX_RELAYER_FEE,
            MAX_REFUND,
            _swapRouter(),
            _wrappedNative(),
            sanctionsOracle
        );
        bytes memory init = abi.encodeCall(Pool.initialize, (config, vaultFactory, address(governance)));
        // The proxy sits at the fixture address, so the domain the proofs were made for is its own.
        deployCodeTo("ERC1967Proxy.sol:ERC1967Proxy", abi.encode(poolImplementation, init), at);
        pool = Pool(at);
        usdcVault = pool.vaultOf(usdcAddress);
        daiVault = pool.vaultOf(daiAddress);
        nativeVault = pool.nativeVault();
    }

    /// @dev A fresh Pool proxy at a new address, on the shared implementations and governance.
    function _newPool(
        IJoinSplitVerifier verifier_,
        uint256 nativeCap,
        address[] memory tokens,
        uint256[] memory caps,
        uint256 maxRelayerFee,
        uint256 maxRefund,
        ISwapRouter02 swapRouter,
        IWETH9 wrappedNative,
        ISanctionsOracle oracle
    ) internal returns (Pool) {
        return _newPool(
            Pool.Config(verifier_, nativeCap, tokens, caps, maxRelayerFee, maxRefund, swapRouter, wrappedNative, oracle)
        );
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
        f.txn.assocRoot = json.readUint(string.concat(key, ".assocRoot"));
        uint256[] memory nullifiers = json.readUintArray(string.concat(key, ".nullifiers"));
        uint256[] memory commitments = json.readUintArray(string.concat(key, ".commitments"));
        bytes[] memory ciphertexts = json.readBytesArray(string.concat(key, ".ciphertexts"));
        for (uint256 j; j < 3; ++j) {
            f.txn.nullifiers[j] = nullifiers[j];
        }
        for (uint256 j; j < OUTPUTS; ++j) {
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
        ext.deadline = vm.parseUint(json.readString(string.concat(key, ".deadline")));
        ext.token = json.readAddress(string.concat(key, ".token"));
        bytes32[] memory hashes = json.readBytes32Array(string.concat(key, ".ciphertextHashes"));
        for (uint256 j; j < OUTPUTS; ++j) {
            ext.ciphertextHashes[j] = hashes[j];
        }
        ext.swapDataHash = json.readBytes32(string.concat(key, ".swapDataHash"));
    }

    function _loadSwap(uint256 i) internal view returns (SwapFixture memory s) {
        s.f = _load(i);
        string memory key = string.concat(".transactions[", vm.toString(i), "].swap");
        s.data.tokenOut = json.readAddress(string.concat(key, ".tokenOut"));
        s.data.minOut = uint128(vm.parseUint(json.readString(string.concat(key, ".minOut"))));
        s.data.path = json.readBytes(string.concat(key, ".path"));
        s.data.surplusP = json.readUint(string.concat(key, ".surplusP"));
        s.data.surplusCiphertextHash = json.readBytes32(string.concat(key, ".surplusCiphertextHash"));
        s.surplusCiphertext = json.readBytes(string.concat(key, ".surplusCiphertext"));
        s.referenceAmountOut = vm.parseUint(json.readString(string.concat(key, ".referenceAmountOut")));
        s.surplusCommitment = json.readUint(string.concat(key, ".surplusCommitment"));
    }

    function _submitSwap(SwapFixture memory s) internal {
        vm.prank(s.f.sender);
        pool.swap(s.f.txn, s.f.ext, s.data, s.f.ciphertexts, s.surplusCiphertext);
    }

    function _expectSwapRevert(SwapFixture memory s, bytes memory reason) internal {
        vm.prank(s.f.sender);
        vm.expectRevert(reason);
        pool.swap(s.f.txn, s.f.ext, s.data, s.f.ciphertexts, s.surplusCiphertext);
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
