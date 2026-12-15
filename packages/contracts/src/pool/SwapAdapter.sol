// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";
import {ISwapRouter02} from "../interfaces/ISwapRouter02.sol";
import {IWETH9} from "../interfaces/IWETH9.sol";
import {
    IPoolManager,
    IUniswapV2Factory,
    IUniswapV2Pair,
    IUniswapV3Factory,
    IUniswapV3Pool,
    IUniswapV3SwapCallback,
    IUnlockCallback,
    PoolKey,
    SwapParams
} from "../interfaces/IUniswap.sol";
import {SafeTransfer} from "../libraries/SafeTransfer.sol";
import {GovernedUpgradeable} from "../governance/GovernedUpgradeable.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {RouteExecutor} from "./RouteExecutor.sol";

/// @title SwapAdapter: one exact-input router over Uniswap v2, v3, v4 and any other venue (ADR-0047)
/// @notice The router every vault calls for a Private Swap. It keeps SwapRouter02's `exactInput` call, so the vaults and
///         the Pool did not change, and routes each hop of the path to what the hop names: a v2 pair, v3 pool or
///         hook-less v4 pool of the chain's official Uniswap deployments, or a "calls" hop that runs arbitrary calls
///         against any other venue (a launchpad bonding curve, a hooked v4 pool through Uniswap's router, an
///         aggregator) inside a `RouteExecutor` clone made for that hop alone. Multi-hop paths may mix them.
///
///         Path: the first token (20 bytes), then per hop a 3-byte field F, for v4 a 3-byte tick spacing, and the
///         hop's output token (20 bytes). A plain Uniswap v3 path is a valid path:
///         - F < 0x800000: a v3 hop with fee tier F;
///         - F == 0x800000: a v2 hop (the pair's fixed 0.30% fee);
///         - F == 0x900000 | fee: a v4 hop through the hook-less pool (fee, tick spacing) of the two tokens;
///         - F == 0xA00000 | fee: the same, but the hop's wrapped native end is the native coin in the v4 pool key;
///         - F == 0xC00000: a calls hop, followed by a 3-byte length L and L bytes of `abi.encode(Call[][])` (the
///           options the executor tries in order) before the hop's output token.
///         The path's tokens are always ERC-20s; the wrapped native coin stands for the native coin.
///
///         The typed v4 hops use only pools with no hooks, since a hook can run any code during the swap. A calls hop
///         can reach anything, hooked pools included: the user's own route, bounded by the user's minimum, which the
///         output vault checks against what actually arrives (ADR-0047).
///
///         Safety: the caller pays in by `transferFrom` of exactly `amountIn`; every hop's output is measured as a
///         balance change, never trusted from a return value; the final output is measured at the recipient and must
///         reach `amountOutMinimum`; an input a pool did not take in full reverts the swap, so nothing stays here. The
///         adapter has no owner and holds nothing between calls; anything sent to it is never paid out.
/// @dev Upgradeable only by the MOOR Governance contract (ADR-0046). The v2 factory, v3 factory, v4 pool manager and
///      wrapped native coin are set once at initialization. Pools are found through their factory (v2, v3) or by
///      their key in the pool manager (v4); a v3 callback is accepted only from the pool this adapter is swapping
///      with, a v4 callback only from the pool manager.
contract SwapAdapter is GovernedUpgradeable, ISwapRouter02, IUniswapV3SwapCallback, IUnlockCallback {
    using SafeTransfer for address;

    /// @custom:storage-location erc7201:moor.storage.SwapAdapter
    struct SwapAdapterStorage {
        IUniswapV2Factory v2Factory;
        IUniswapV3Factory v3Factory;
        IPoolManager poolManager;
        IWETH9 wrappedNative;
        RouteExecutor routeExecutor;
    }

    uint24 public constant V2_HOP = 0x800000;
    uint24 public constant V4_HOP = 0x900000;
    uint24 public constant V4_NATIVE_HOP = 0xA00000;
    uint24 public constant CALLS_HOP = 0xC00000;
    uint24 private constant KIND_MASK = 0xF00000;
    uint24 private constant FEE_MASK = 0x0FFFFF;
    /// @dev TickMath's MIN_SQRT_RATIO + 1 and MAX_SQRT_RATIO - 1 (v3), the same bounds as v4's MIN/MAX_SQRT_PRICE.
    uint160 private constant MIN_PRICE_LIMIT = 4295128740;
    uint160 private constant MAX_PRICE_LIMIT = 1461446703485210103287273052203988822378723970341;
    /// @dev keccak256(abi.encode(uint256(keccak256("moor.storage.SwapAdapter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SWAP_ADAPTER_STORAGE = 0x368cc6703ff51c58803b852be021629ccd779a8745f83953db5827b23e1fe800;

    bool private transient _entered;
    /// @dev The v3 pool of the hop being swapped, the only address whose callback is paid; cleared once paid.
    address private transient _v3Pool;
    /// @dev Input of the first hop a calls hop did not spend, returned to the caller at the end.
    uint256 private transient _unspent;

    error Reentrancy();
    error InvalidAddress();
    error NativeValueNotAccepted();
    error InvalidPath();
    error UnsupportedHop(uint24 field);
    error NoPool(address tokenIn, address tokenOut, uint24 fee);
    error NoNativeEnd();
    error AmountTooLarge();
    error PartialFill(uint256 expected, uint256 taken);
    error ZeroOutput();
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error RecipientIsAdapter();
    error UnexpectedCaller(address caller);

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    function initialize(
        IUniswapV2Factory v2Factory_,
        IUniswapV3Factory v3Factory_,
        IPoolManager poolManager_,
        IWETH9 wrappedNative_,
        address governance_
    ) external initializer {
        __Governed_init(governance_);
        if (
            address(v2Factory_).code.length == 0 || address(v3Factory_).code.length == 0
                || address(poolManager_).code.length == 0 || address(wrappedNative_).code.length == 0
        ) revert InvalidAddress();
        SwapAdapterStorage storage $ = _storage();
        $.v2Factory = v2Factory_;
        $.v3Factory = v3Factory_;
        $.poolManager = poolManager_;
        $.wrappedNative = wrappedNative_;
        $.routeExecutor = new RouteExecutor(address(this), wrappedNative_);
    }

    /// @notice Accepts the native coin only from the wrapped native coin (an unwrap) and the v4 pool manager (a take).
    receive() external payable {
        SwapAdapterStorage storage $ = _storage();
        if (msg.sender != address($.wrappedNative) && msg.sender != address($.poolManager)) {
            revert UnexpectedCaller(msg.sender);
        }
    }

    function v2Factory() external view returns (IUniswapV2Factory) {
        return _storage().v2Factory;
    }

    function v3Factory() external view returns (IUniswapV3Factory) {
        return _storage().v3Factory;
    }

    function poolManager() external view returns (IPoolManager) {
        return _storage().poolManager;
    }

    function wrappedNative() external view returns (IWETH9) {
        return _storage().wrappedNative;
    }

    /// @notice The implementation every calls hop clones.
    function routeExecutor() external view returns (RouteExecutor) {
        return _storage().routeExecutor;
    }

    /// @notice Swaps exactly `amountIn` of the path's first token, pulled from the caller, along the path and pays the
    ///         last token to `recipient`. Reverts unless the recipient's balance rose by at least `amountOutMinimum`.
    /// @return amountOut What the recipient's balance of the last token rose by.
    function exactInput(ExactInputParams calldata params)
        external
        payable
        override
        nonReentrant
        returns (uint256 amountOut)
    {
        if (msg.value != 0) revert NativeValueNotAccepted();
        address recipient = params.recipient;
        if (recipient == address(this)) revert RecipientIsAdapter();
        bytes calldata path = params.path;
        if (path.length < 43) revert InvalidPath();

        address first = address(bytes20(path[:20]));
        address token = first;
        uint256 amount = _measuredIn(token, msg.sender, params.amountIn);
        uint256 offset = 20;
        while (offset < path.length) {
            if (path.length < offset + 23) revert InvalidPath();
            uint24 field = uint24(bytes3(path[offset:offset + 3]));
            offset += 3;
            if (field == CALLS_HOP) {
                if (path.length < offset + 3) revert InvalidPath();
                uint256 length = uint24(bytes3(path[offset:offset + 3]));
                offset += 3;
                if (path.length < offset + length + 20) revert InvalidPath();
                address out = address(bytes20(path[offset + length:offset + length + 20]));
                amount = _callsHop(token, out, amount, path[offset:offset + length], recipient, offset == 26);
                offset += length + 20;
                token = out;
                continue;
            }
            int24 tickSpacing;
            if (field & KIND_MASK == V4_HOP || field & KIND_MASK == V4_NATIVE_HOP) {
                if (path.length < offset + 23) revert InvalidPath();
                tickSpacing = int24(uint24(bytes3(path[offset:offset + 3])));
                offset += 3;
            }
            address next = address(bytes20(path[offset:offset + 20]));
            offset += 20;
            amount = _hop(field, tickSpacing, token, next, amount);
            token = next;
        }

        uint256 unspent = _unspent;
        if (unspent != 0) {
            _unspent = 0;
            first.safeTransfer(msg.sender, unspent);
        }
        uint256 before = IERC20Minimal(token).balanceOf(recipient);
        token.safeTransfer(recipient, amount);
        amountOut = IERC20Minimal(token).balanceOf(recipient) - before;
        if (amountOut < params.amountOutMinimum) revert InsufficientOutput(amountOut, params.amountOutMinimum);
    }

    /// @notice Pays a v3 pool this adapter is swapping with exactly the input the hop committed to.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external override {
        if (msg.sender != _v3Pool || msg.sender == address(0)) revert UnexpectedCaller(msg.sender);
        _v3Pool = address(0);
        (address tokenIn, uint256 amountIn) = abi.decode(data, (address, uint256));
        uint256 owed = uint256(amount0Delta > 0 ? amount0Delta : amount1Delta);
        if (owed != amountIn) revert PartialFill(amountIn, owed);
        tokenIn.safeTransfer(msg.sender, owed);
    }

    /// @notice Runs one v4 hop inside the pool manager's lock: swap, pay the input, take the output to this adapter.
    function unlockCallback(bytes calldata data) external override returns (bytes memory) {
        IPoolManager manager = _storage().poolManager;
        if (msg.sender != address(manager)) revert UnexpectedCaller(msg.sender);
        (PoolKey memory key, bool zeroForOne, uint256 amountIn) = abi.decode(data, (PoolKey, bool, uint256));
        int256 delta = manager.swap(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT
            }),
            ""
        );
        int128 amount0 = int128(delta >> 128);
        int128 amount1 = int128(delta);
        (int128 paid, int128 received) = zeroForOne ? (amount0, amount1) : (amount1, amount0);
        if (paid > 0 || uint256(uint128(-paid)) != amountIn) revert PartialFill(amountIn, uint256(uint128(-paid)));
        if (received <= 0) revert ZeroOutput();
        (address currencyIn, address currencyOut) =
            zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        if (currencyIn == address(0)) {
            manager.settle{value: amountIn}();
        } else {
            manager.sync(currencyIn);
            currencyIn.safeTransfer(address(manager), amountIn);
            manager.settle();
        }
        uint256 amountOut = uint256(uint128(received));
        manager.take(currencyOut, address(this), amountOut);
        return abi.encode(amountOut);
    }

    /// @dev A calls hop: a fresh executor clone gets exactly `amountIn`, runs the route's first option that succeeds and
    ///      hands back all it holds of both tokens. Returns this adapter's measured gain of `tokenOut`. What the route
    ///      did not spend of the path's first token goes back to the caller at the end; unspent input of a later hop
    ///      reverts, since only the first token has somewhere to go back to.
    function _callsHop(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        bytes calldata route,
        address recipient,
        bool firstHop
    ) private returns (uint256 amountOut) {
        if (amountIn == 0) revert ZeroOutput();
        if (tokenIn == tokenOut) revert InvalidPath();
        RouteExecutor.Call[][] memory options = abi.decode(route, (RouteExecutor.Call[][]));
        address[] memory forbidden = new address[](2);
        forbidden[0] = msg.sender;
        forbidden[1] = recipient;
        uint256 inBefore = IERC20Minimal(tokenIn).balanceOf(address(this)) - amountIn;
        uint256 outBefore = IERC20Minimal(tokenOut).balanceOf(address(this));
        address executor = Clones.clone(address(_storage().routeExecutor));
        tokenIn.safeTransfer(executor, amountIn);
        RouteExecutor(payable(executor)).run(tokenIn, tokenOut, forbidden, options);
        amountOut = IERC20Minimal(tokenOut).balanceOf(address(this)) - outBefore;
        if (amountOut == 0) revert ZeroOutput();
        uint256 leftover = IERC20Minimal(tokenIn).balanceOf(address(this)) - inBefore;
        if (leftover != 0) {
            if (!firstHop) revert PartialFill(amountIn, amountIn - leftover);
            _unspent = leftover;
        }
    }

    /// @dev Pulls `amount` and returns what actually arrived.
    function _measuredIn(address token, address from, uint256 amount) private returns (uint256) {
        uint256 before = IERC20Minimal(token).balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        return IERC20Minimal(token).balanceOf(address(this)) - before;
    }

    /// @dev One hop; returns this adapter's measured balance increase of `tokenOut`.
    function _hop(uint24 field, int24 tickSpacing, address tokenIn, address tokenOut, uint256 amountIn)
        private
        returns (uint256 amountOut)
    {
        if (amountIn == 0) revert ZeroOutput();
        if (amountIn > uint256(uint128(type(int128).max))) revert AmountTooLarge();
        if (tokenIn == tokenOut) revert InvalidPath();
        uint256 before = IERC20Minimal(tokenOut).balanceOf(address(this));
        uint24 kind = field & KIND_MASK;
        if (field < V2_HOP) {
            _v3Hop(tokenIn, tokenOut, field, amountIn);
        } else if (field == V2_HOP) {
            _v2Hop(tokenIn, tokenOut, amountIn);
        } else if (kind == V4_HOP || kind == V4_NATIVE_HOP) {
            _v4Hop(tokenIn, tokenOut, field & FEE_MASK, tickSpacing, kind == V4_NATIVE_HOP, amountIn);
        } else {
            revert UnsupportedHop(field);
        }
        amountOut = IERC20Minimal(tokenOut).balanceOf(address(this)) - before;
        if (amountOut == 0) revert ZeroOutput();
    }

    /// @dev Pays the pair first and measures what it received (fee-on-transfer safe), then asks for the constant-product
    ///      output with v2's 0.30% fee, as Uniswap's router does.
    function _v2Hop(address tokenIn, address tokenOut, uint256 amountIn) private {
        address pair = _storage().v2Factory.getPair(tokenIn, tokenOut);
        if (pair == address(0)) revert NoPool(tokenIn, tokenOut, V2_HOP);
        (uint256 reserve0, uint256 reserve1,) = IUniswapV2Pair(pair).getReserves();
        bool zeroForOne = tokenIn < tokenOut;
        (uint256 reserveIn, uint256 reserveOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        tokenIn.safeTransfer(pair, amountIn);
        uint256 received = IERC20Minimal(tokenIn).balanceOf(pair) - reserveIn;
        uint256 withFee = received * 997;
        uint256 out = (withFee * reserveOut) / (reserveIn * 1000 + withFee);
        if (out == 0) revert ZeroOutput();
        IUniswapV2Pair(pair).swap(zeroForOne ? 0 : out, zeroForOne ? out : 0, address(this), "");
    }

    function _v3Hop(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn) private {
        address pool = _storage().v3Factory.getPool(tokenIn, tokenOut, fee);
        if (pool == address(0)) revert NoPool(tokenIn, tokenOut, fee);
        bool zeroForOne = tokenIn < tokenOut;
        _v3Pool = pool;
        IUniswapV3Pool(pool)
            .swap(
                address(this),
                zeroForOne,
                int256(amountIn),
                zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT,
                abi.encode(tokenIn, amountIn)
            );
        // The callback clears it; still set means the pool never asked to be paid.
        if (_v3Pool != address(0)) revert PartialFill(amountIn, 0);
    }

    /// @dev A hook-less v4 pool. With `nativeEnd`, the hop's wrapped-native token is the native coin in the pool key:
    ///      it is unwrapped before an input and wrapped after an output, so the path and the vaults see only ERC-20s.
    function _v4Hop(address tokenIn, address tokenOut, uint24 fee, int24 tickSpacing, bool nativeEnd, uint256 amountIn)
        private
    {
        SwapAdapterStorage storage $ = _storage();
        address wrapped = address($.wrappedNative);
        address currencyIn = tokenIn;
        address currencyOut = tokenOut;
        if (nativeEnd) {
            if (tokenIn == wrapped) currencyIn = address(0);
            else if (tokenOut == wrapped) currencyOut = address(0);
            else revert NoNativeEnd();
        }
        bool zeroForOne = currencyIn < currencyOut;
        PoolKey memory key = PoolKey({
            currency0: zeroForOne ? currencyIn : currencyOut,
            currency1: zeroForOne ? currencyOut : currencyIn,
            fee: fee,
            tickSpacing: tickSpacing,
            hooks: address(0)
        });
        if (currencyIn == address(0)) $.wrappedNative.withdraw(amountIn);
        uint256 amountOut = abi.decode($.poolManager.unlock(abi.encode(key, zeroForOne, amountIn)), (uint256));
        if (currencyOut == address(0)) $.wrappedNative.deposit{value: amountOut}();
    }

    function _storage() private pure returns (SwapAdapterStorage storage $) {
        assembly ("memory-safe") {
            $.slot := SWAP_ADAPTER_STORAGE
        }
    }
}
