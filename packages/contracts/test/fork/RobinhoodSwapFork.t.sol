// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {Governance} from "../../src/governance/Governance.sol";
import {IERC20Minimal} from "../../src/interfaces/IERC20Minimal.sol";
import {IJoinSplitVerifier} from "../../src/interfaces/IJoinSplitVerifier.sol";
import {ISanctionsOracle} from "../../src/interfaces/ISanctionsOracle.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {IPoolManager, IUniswapV2Factory, IUniswapV3Factory} from "../../src/interfaces/IUniswap.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {SwapAdapter} from "../../src/pool/SwapAdapter.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {VaultFactory} from "../../src/pool/VaultFactory.sol";

/// @dev Accepts every proof: these tests exercise the Pool, vaults and adapter against live Uniswap pools, not the
///      circuit, whose proofs are covered by the fixture tests.
contract AcceptAllVerifier is IJoinSplitVerifier {
    function verifyProof(bytes calldata, uint256[20] calldata) external pure returns (bool) {
        return true;
    }
}

/// @notice ADR-0047 against live Robinhood Chain state, with the official Uniswap v2, v3 and v4 deployments and real
///         pools (checked on chain 2026-12-16). Runs only with MOOR_FORK_RPC set; it is not in CI, since it needs the
///         network. `MOOR_FORK_RPC=https://rpc.mainnet.chain.robinhood.com forge test --match-path test/fork/*`
contract RobinhoodSwapForkTest is Test {
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant AAPL = 0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9;
    address internal constant PONS = 0x39dBED3a2bd333467115dE45665cC57F813C4571;
    address internal constant V2_FACTORY = 0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f;
    address internal constant V3_FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA;
    address internal constant V4_POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;

    uint24 internal constant V2 = 0x800000;
    uint24 internal constant V4 = 0x900000;
    uint24 internal constant V4_NATIVE = 0xA00000;
    uint256 internal constant FIELD_SIZE = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;

    bool internal forked;
    SwapAdapter internal adapter;
    Pool internal pool;
    uint256 internal nextNullifier = 1;

    function setUp() public {
        string memory rpc = vm.envOr("MOOR_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        forked = true;

        Governance governance = new Governance(address(this));
        bytes memory init = abi.encodeCall(
            SwapAdapter.initialize,
            (
                IUniswapV2Factory(V2_FACTORY),
                IUniswapV3Factory(V3_FACTORY),
                IPoolManager(V4_POOL_MANAGER),
                IWETH9(WETH),
                address(governance)
            )
        );
        adapter = SwapAdapter(payable(address(new ERC1967Proxy(address(new SwapAdapter()), init))));
        VaultFactory factory =
            new VaultFactory(address(new UpgradeableBeacon(address(new Vault()), address(governance))));
        Pool.Config memory config = Pool.Config({
            verifier: new AcceptAllVerifier(),
            nativeDepositCap: 100 ether,
            tokens: new address[](0),
            tokenDepositCaps: new uint256[](0),
            maxRelayerFee: 0.01 ether,
            maxRefund: 0,
            swapRouter: ISwapRouter02(address(adapter)),
            wrappedNative: IWETH9(WETH),
            sanctionsOracle: ISanctionsOracle(address(0))
        });
        pool = Pool(
            address(
                new ERC1967Proxy(
                    address(new Pool()), abi.encodeCall(Pool.initialize, (config, factory, address(governance)))
                )
            )
        );
    }

    // ---- The adapter alone, called as a vault would call it ----

    function test_v3SingleHopBothWays() public {
        if (!forked) return;
        uint256 aapl = _swap(abi.encodePacked(WETH, uint24(500), AAPL), 0.1 ether);
        emit log_named_uint("AAPL for 0.1 WETH (v3 0.05%)", aapl);
        uint256 back = _swap(abi.encodePacked(AAPL, uint24(500), WETH), aapl);
        emit log_named_uint("WETH back (v3 0.05%)", back);
        assertGt(back, 0.098 ether);
        assertLt(back, 0.1 ether);
    }

    function test_v2SingleHop() public {
        if (!forked) return;
        uint256 pons = _swap(abi.encodePacked(WETH, V2, PONS), 0.01 ether);
        emit log_named_uint("PONS for 0.01 WETH (v2)", pons);
        uint256 back = _swap(abi.encodePacked(PONS, V2, WETH), pons);
        assertGt(back, 0.0095 ether);
        assertLt(back, 0.01 ether);
    }

    /// @dev PONS -(v3 1%)-> WETH -(v2)-> USDG -(v3 0.05%)-> AAPL: three hops, two versions.
    function test_multiHopAcrossVersions() public {
        if (!forked) return;
        uint256 pons = _swap(abi.encodePacked(WETH, uint24(10_000), PONS), 0.05 ether);
        bytes memory path = abi.encodePacked(PONS, uint24(10_000), WETH, V2, USDG, uint24(500), AAPL);
        uint256 aapl = _swap(path, pons);
        emit log_named_uint("AAPL from PONS over three hops", aapl);
        assertGt(aapl, 0);
    }

    /// @dev The hook-less v4 ETH/PONS pool, 0.30% and tick spacing 60, the deepest PONS pool on v4: the adapter
    ///      unwraps WETH to pay the native side and wraps the native output.
    function test_v4HooklessNativePool() public {
        if (!forked) return;
        uint256 pons = _swap(abi.encodePacked(WETH, V4_NATIVE | uint24(3000), int24(60), PONS), 0.05 ether);
        emit log_named_uint("PONS for 0.05 ETH (v4 native, hook-less)", pons);
        uint256 weth = _swap(abi.encodePacked(PONS, V4_NATIVE | uint24(3000), int24(60), WETH), pons);
        emit log_named_uint("WETH back (v4 native)", weth);
        assertGt(weth, 0.049 ether);
        assertLt(weth, 0.05 ether);
        assertEq(address(adapter).balance, 0);
    }

    /// @dev The hook-less v4 WETH/PONS pool (both ERC-20s), 1% and tick spacing 200.
    function test_v4HooklessTokenPool() public {
        if (!forked) return;
        uint256 pons = _swap(abi.encodePacked(WETH, V4 | uint24(10_000), int24(200), PONS), 0.001 ether);
        emit log_named_uint("PONS for 0.001 WETH (v4, hook-less)", pons);
        assertGt(pons, 0);
    }

    /// @dev A v4 key the adapter builds always has no hooks; a pool that only exists with a hook is not found and the
    ///      pool manager refuses the swap.
    function test_v4NeverReachesAHookedPool() public {
        if (!forked) return;
        _fund(0.001 ether);
        IERC20Minimal(WETH).approve(address(adapter), 0.001 ether);
        // No hook-less ETH/PONS pool at a 0.42% fee exists.
        bytes memory path = abi.encodePacked(WETH, V4_NATIVE | uint24(4200), int24(84), PONS);
        vm.expectRevert();
        adapter.exactInput(ISwapRouter02.ExactInputParams(path, address(this), 0.001 ether, 1));
    }

    function test_minOutIsEnforcedByTheAdapter() public {
        if (!forked) return;
        bytes memory path = abi.encodePacked(WETH, uint24(500), AAPL);
        _fund(0.01 ether);
        IERC20Minimal(WETH).approve(address(adapter), 0.01 ether);
        vm.expectRevert();
        adapter.exactInput(ISwapRouter02.ExactInputParams(path, address(this), 0.01 ether, type(uint128).max));
    }

    function test_refusesAPoolThatDoesNotExist() public {
        if (!forked) return;
        _fund(0.01 ether);
        IERC20Minimal(WETH).approve(address(adapter), 0.01 ether);
        // There is no v3 pool at a 0.42% tier.
        bytes memory path = abi.encodePacked(WETH, uint24(4200), AAPL);
        vm.expectRevert(abi.encodeWithSelector(SwapAdapter.NoPool.selector, WETH, AAPL, uint24(4200)));
        adapter.exactInput(ISwapRouter02.ExactInputParams(path, address(this), 0.01 ether, 1));
    }

    // ---- Through the Pool: deposit ETH, then private swaps into tokens that have no vault yet ----

    function test_poolSwapsEthIntoNewTokensAndBack() public {
        if (!forked) return;
        _depositEth(5 ether);
        assertEq(address(pool.vaultOf(AAPL)), address(0));

        uint256 gas = gasleft();
        uint256 aapl = _poolSwap(address(0), AAPL, 1 ether, abi.encodePacked(WETH, uint24(500), AAPL));
        emit log_named_uint(
            "gas: Pool.swap ETH to AAPL, v3, creating the AAPL vault (helpers included)", gas - gasleft()
        );
        Vault aaplVault = pool.vaultOf(AAPL);
        assertTrue(address(aaplVault) != address(0));
        assertEq(aaplVault.backed(), aapl);
        assertEq(IERC20Minimal(AAPL).balanceOf(address(aaplVault)), aapl);

        uint256 pons = _poolSwap(address(0), PONS, 1 ether, abi.encodePacked(WETH, uint24(10_000), PONS));
        assertEq(pool.vaultOf(PONS).backed(), pons);
        uint256 usdg = _poolSwap(address(0), USDG, 1 ether, abi.encodePacked(WETH, V2, USDG));
        // PONS to the native coin through the hook-less v4 ETH pool.
        uint256 ethFromPons =
            _poolSwap(PONS, address(0), pons / 2, abi.encodePacked(PONS, V4_NATIVE | uint24(3000), int24(60), WETH));
        assertGt(ethFromPons, 0);
        assertEq(pool.vaultOf(USDG).backed(), usdg);

        // Back to the native coin, from a token whose vault the swap above created.
        uint256 nativeBefore = pool.nativeVault().backed();
        gas = gasleft();
        uint256 eth = _poolSwap(AAPL, address(0), aapl / 2, abi.encodePacked(AAPL, uint24(500), WETH));
        emit log_named_uint("gas: Pool.swap AAPL to ETH, v3, both vaults exist (helpers included)", gas - gasleft());
        assertEq(pool.nativeVault().backed(), nativeBefore + eth);
        assertEq(address(pool.nativeVault()).balance, pool.nativeVault().backed() + pool.nativeVault().accruedFees());
        assertEq(IERC20Minimal(WETH).balanceOf(address(adapter)), 0);
        emit log_named_uint("AAPL vault", aapl);
        emit log_named_uint("PONS vault", pons);
        emit log_named_uint("USDG vault", usdg);
    }

    // ---- helpers ----

    /// @dev Pays `amountIn` of the path's first token from this contract (WETH is wrapped first) and returns what
    ///      this contract received.
    function _swap(bytes memory path, uint256 amountIn) internal returns (uint256 out) {
        address tokenIn = address(bytes20(_slice(path, 0)));
        address tokenOut = address(bytes20(_slice(path, path.length - 20)));
        if (tokenIn == WETH) _fund(amountIn);
        IERC20Minimal(tokenIn).approve(address(adapter), amountIn);
        uint256 before = IERC20Minimal(tokenOut).balanceOf(address(this));
        out = adapter.exactInput(ISwapRouter02.ExactInputParams(path, address(this), amountIn, 1));
        assertEq(IERC20Minimal(tokenOut).balanceOf(address(this)) - before, out);
        assertEq(IERC20Minimal(tokenIn).allowance(address(this), address(adapter)), 0);
    }

    function _fund(uint256 amount) internal {
        vm.deal(address(this), address(this).balance + amount);
        IWETH9(WETH).deposit{value: amount}();
    }

    function _slice(bytes memory data, uint256 at) internal pure returns (bytes20 word) {
        assembly ("memory-safe") {
            word := mload(add(add(data, 32), at))
        }
    }

    function _depositEth(uint256 amount) internal {
        Pool.ExtData memory ext = _ext();
        ext.extAmount = int256(amount);
        vm.deal(address(this), amount);
        pool.transact{value: amount}(_txn(), ext, _ciphertexts());
    }

    /// @return amountOut What the output vault was credited.
    function _poolSwap(address tokenIn, address tokenOut, uint256 entered, bytes memory path)
        internal
        returns (uint256 amountOut)
    {
        uint256 fee = pool.swapFee(entered);
        Pool.SwapData memory data = Pool.SwapData({
            tokenOut: tokenOut, minOut: 1, path: path, surplusP: 12345, surplusCiphertextHash: keccak256("surplus")
        });
        Pool.ExtData memory ext = _ext();
        ext.token = tokenIn;
        ext.extAmount = -int256(entered - fee);
        ext.moorFee = fee;
        ext.swapDataHash = keccak256(abi.encode(data));
        vm.recordLogs();
        pool.swap(_txn(), ext, data, _ciphertexts(), "surplus");
        amountOut = _lastSwapOut();
    }

    function _lastSwapOut() internal view returns (uint256 amountOut) {
        bytes32 topic = keccak256("SwapExecuted(address,address,uint256,uint256,uint256,uint256)");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == topic) {
                (, amountOut,,) = abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
            }
        }
    }

    function _ext() internal view returns (Pool.ExtData memory ext) {
        ext.deadline = block.timestamp + 1 hours;
        bytes[5] memory ciphertexts = _ciphertexts();
        for (uint256 i; i < 5; ++i) {
            ext.ciphertextHashes[i] = keccak256(ciphertexts[i]);
        }
    }

    function _txn() internal returns (Pool.Transaction memory txn) {
        txn.proof = new bytes(512);
        txn.root = pool.currentRoot();
        for (uint256 i; i < 3; ++i) {
            txn.nullifiers[i] = nextNullifier++;
        }
        for (uint256 i; i < 5; ++i) {
            txn.commitments[i] = uint256(keccak256(abi.encode(nextNullifier, i))) % FIELD_SIZE;
        }
    }

    function _ciphertexts() internal pure returns (bytes[5] memory c) {
        for (uint256 i; i < 5; ++i) {
            c[i] = abi.encodePacked("note ", i);
        }
    }

    receive() external payable {}
}
