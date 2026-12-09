// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IERC20Minimal} from "./interfaces/IERC20Minimal.sol";
import {SafeTransfer} from "./libraries/SafeTransfer.sol";

/// @title MoorLimit: public limit orders filled by anyone
/// @notice A maker places an order on chain and keeps the input in their own wallet, with an allowance to this
///         contract. Once the market reaches the order's price, any keeper can fill it: this contract pulls the input,
///         keeps the MOOR fee, swaps the rest through a venue on a list fixed at deployment and pays the maker at
///         least `minAmountOut` after every fee. The keeper is paid from the output, up to the maker's `maxKeeperFee`.
///         Orders are public: the maker, tokens, amounts and price are visible to everyone from the moment of placing.
/// @dev No owner, admin, pause, freeze, seizure, upgrade or recovery path. Fee recipient, fee rate and venue list are
///      fixed in the constructor. Funds sit here only inside a fill: every unit of input and output that arrives
///      during a fill leaves before it ends. Fills are all-or-nothing. A native-coin output is the wrapped token
///      unwrapped by the venue (for Uniswap SwapRouter02: a multicall that ends in `unwrapWETH9` to this contract).
///      The venue calldata must name this contract as the output recipient; output sent elsewhere is not measured
///      and the fill reverts.
contract MoorLimit {
    using SafeTransfer for address;

    struct Order {
        address maker;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minAmountOut;
        uint256 maxKeeperFee;
        uint256 expiry;
        uint256 nonce;
    }

    enum Status {
        None,
        Live,
        Filled,
        Cancelled
    }

    address public constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    uint256 public constant MAX_FEE_BPS = 10;
    uint256 private constant BPS = 10_000;

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(address maker,address tokenIn,address tokenOut,uint256 amountIn,uint256 minAmountOut,uint256 maxKeeperFee,uint256 expiry,uint256 nonce)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("MoorLimit");
    bytes32 private constant VERSION_HASH = keccak256("1");

    address public immutable feeRecipient;
    uint256 public immutable feeBps;
    uint256 private immutable _deployChainId;
    bytes32 private immutable _deployDomainSeparator;

    address[] private _targets;
    mapping(address target => bool) public isAllowedTarget;
    mapping(bytes32 orderHash => Status) public orderStatus;

    /// @dev Transient (EIP-1153): set only for the duration of a call into this contract.
    bool private transient _entered;
    /// @dev Transient: set only while a fill with native output runs, so native coin can arrive only then.
    bool private transient _nativeOut;

    event OrderPlaced(
        bytes32 indexed orderHash,
        address indexed maker,
        address indexed tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        uint256 maxKeeperFee,
        uint256 expiry,
        uint256 nonce
    );
    event OrderCancelled(bytes32 indexed orderHash, address indexed maker);
    /// @notice `amountIn` is what arrived from the maker, `fee` is in `tokenIn`, `amountOut` is the venue output
    ///         before the keeper fee and `makerAmount` is what the maker's balance actually grew by.
    event OrderFilled(
        bytes32 indexed orderHash,
        address indexed maker,
        address indexed keeper,
        address target,
        uint256 amountIn,
        uint256 fee,
        uint256 amountOut,
        uint256 keeperFee,
        uint256 makerAmount
    );

    error Reentrancy();
    error ZeroAddress();
    error FeeTooHigh(uint256 feeBps);
    error NoTargets();
    error InvalidTarget(address target);
    error DuplicateTarget(address target);
    error NotMaker();
    error InvalidOrder();
    error OrderExists(bytes32 orderHash);
    error OrderNotLive(bytes32 orderHash, Status status);
    error OrderExpired(bytes32 orderHash);
    error TargetNotAllowed(address target);
    error KeeperFeeTooHigh(uint256 keeperFee, uint256 maxKeeperFee);
    error SwapCallFailed();
    error InsufficientOutput(uint256 makerAmount, uint256 minAmountOut);
    error NativeTransferFailed(address to);
    error UnexpectedNative();

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
        _nativeOut = false;
    }

    constructor(address feeRecipient_, uint256 feeBps_, address[] memory targets_) {
        if (feeRecipient_ == address(0)) revert ZeroAddress();
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh(feeBps_);
        if (targets_.length == 0) revert NoTargets();
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
        for (uint256 i; i < targets_.length; ++i) {
            address target = targets_[i];
            if (target == address(0) || target == NATIVE || target == address(this) || target.code.length == 0) {
                revert InvalidTarget(target);
            }
            if (isAllowedTarget[target]) revert DuplicateTarget(target);
            isAllowedTarget[target] = true;
            _targets.push(target);
        }
        _deployChainId = block.chainid;
        _deployDomainSeparator = _buildDomainSeparator();
    }

    /// @dev Native coin is accepted only from the venue during a fill whose output is native.
    receive() external payable {
        if (!_entered || !_nativeOut) revert UnexpectedNative();
    }

    function allowedTargets() external view returns (address[] memory) {
        return _targets;
    }

    function domainSeparator() public view returns (bytes32) {
        // Recomputed after a chain split so an order hash never matches across chains.
        return block.chainid == _deployChainId ? _deployDomainSeparator : _buildDomainSeparator();
    }

    function hashOrder(Order calldata order) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), keccak256(abi.encode(ORDER_TYPEHASH, order))));
    }

    /// @notice Publishes `order`. The caller must be the maker and must approve this contract for `amountIn` of
    ///         `tokenIn` before a keeper can fill it. A cancelled or filled order cannot be placed again; use a new
    ///         nonce.
    function place(Order calldata order) external nonReentrant returns (bytes32 orderHash) {
        if (msg.sender != order.maker) revert NotMaker();
        if (
            order.tokenIn == address(0) || order.tokenIn == NATIVE || order.tokenOut == address(0)
                || order.tokenIn == order.tokenOut || order.amountIn == 0 || order.minAmountOut == 0
                || order.expiry <= block.timestamp
        ) revert InvalidOrder();

        orderHash = hashOrder(order);
        if (orderStatus[orderHash] != Status.None) revert OrderExists(orderHash);
        orderStatus[orderHash] = Status.Live;

        emit OrderPlaced(
            orderHash,
            order.maker,
            order.tokenIn,
            order.tokenOut,
            order.amountIn,
            order.minAmountOut,
            order.maxKeeperFee,
            order.expiry,
            order.nonce
        );
    }

    function cancel(Order calldata order) external nonReentrant {
        if (msg.sender != order.maker) revert NotMaker();
        bytes32 orderHash = hashOrder(order);
        Status status = orderStatus[orderHash];
        if (status != Status.Live) revert OrderNotLive(orderHash, status);
        orderStatus[orderHash] = Status.Cancelled;
        emit OrderCancelled(orderHash, order.maker);
    }

    /// @notice Fills `order` in full by calling `target`, a venue on the fixed list, with `data`. Anyone may call.
    ///         The caller receives `keeperFee` of the output; the maker receives the rest and at least `minAmountOut`.
    ///         `minAmountOut` is the maker's only price guarantee. The keeper writes `data`, so it can route any output
    ///         above `minAmountOut + keeperFee` elsewhere (a sandwich, a split route, a fee-taking sweep);
    ///         `maxKeeperFee` caps only what this contract pays the keeper. Set `minAmountOut` to the price you want.
    function fill(Order calldata order, address target, bytes calldata data, uint256 keeperFee)
        external
        nonReentrant
        returns (uint256 makerAmount)
    {
        bytes32 orderHash = hashOrder(order);
        _checkFill(order, orderHash, target, keeperFee);
        orderStatus[orderHash] = Status.Filled;
        if (order.tokenOut == NATIVE) _nativeOut = true;

        (uint256 received, uint256 fee, uint256 amountOut) = _swap(order, target, data);
        if (amountOut <= keeperFee) revert InsufficientOutput(0, order.minAmountOut);
        if (keeperFee != 0) _send(order.tokenOut, msg.sender, keeperFee);

        // Measured at the maker so fee-on-transfer output cannot short them below their minimum.
        uint256 makerBefore = _balanceOf(order.tokenOut, order.maker);
        _send(order.tokenOut, order.maker, amountOut - keeperFee);
        makerAmount = _balanceOf(order.tokenOut, order.maker) - makerBefore;
        if (makerAmount < order.minAmountOut) revert InsufficientOutput(makerAmount, order.minAmountOut);

        emit OrderFilled(orderHash, order.maker, msg.sender, target, received, fee, amountOut, keeperFee, makerAmount);
    }

    /// @dev Pulls the input, pays the MOOR fee, runs the venue and hands unspent input back to the maker. Returns the
    ///      input that arrived, the fee and the output that arrived here.
    function _swap(Order calldata order, address target, bytes calldata data)
        private
        returns (uint256 received, uint256 fee, uint256 amountOut)
    {
        address tokenIn = order.tokenIn;
        uint256 inBefore = _balance(tokenIn);
        tokenIn.safeTransferFrom(order.maker, address(this), order.amountIn);
        received = _balance(tokenIn) - inBefore;
        if (received == 0) revert InvalidOrder();

        fee = received * feeBps / BPS;
        if (fee != 0) tokenIn.safeTransfer(feeRecipient, fee);

        // Read only after the input arrived, so a token with two entry points over one ledger cannot count the
        // maker's own input as output.
        uint256 outBefore = _balance(order.tokenOut);
        _callTarget(tokenIn, received - fee, target, data);

        // Underflows, and so fails closed, if the venue took more input than it was approved for.
        uint256 unspent = _balance(tokenIn) - inBefore;
        amountOut = _balance(order.tokenOut) - outBefore;
        if (unspent != 0) tokenIn.safeTransfer(order.maker, unspent);
    }

    function _checkFill(Order calldata order, bytes32 orderHash, address target, uint256 keeperFee) private view {
        Status status = orderStatus[orderHash];
        if (status != Status.Live) revert OrderNotLive(orderHash, status);
        if (block.timestamp > order.expiry) revert OrderExpired(orderHash);
        // Token addresses are never valid targets: a call to a token from here could spend makers' allowances.
        if (!isAllowedTarget[target] || target == order.tokenIn || target == order.tokenOut) {
            revert TargetNotAllowed(target);
        }
        if (keeperFee > order.maxKeeperFee) revert KeeperFeeTooHigh(keeperFee, order.maxKeeperFee);
    }

    function _callTarget(address tokenIn, uint256 forwarded, address target, bytes calldata data) private {
        tokenIn.forceApprove(target, forwarded);
        (bool ok, bytes memory ret) = target.call(data);
        // Never leave an allowance behind, whatever the venue pulled.
        if (IERC20Minimal(tokenIn).allowance(address(this), target) != 0) tokenIn.forceApprove(target, 0);
        if (!ok) {
            if (ret.length == 0) revert SwapCallFailed();
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function _send(address token, address to, uint256 amount) private {
        if (token == NATIVE) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert NativeTransferFailed(to);
        } else {
            token.safeTransfer(to, amount);
        }
    }

    function _balance(address token) private view returns (uint256) {
        return _balanceOf(token, address(this));
    }

    function _balanceOf(address token, address account) private view returns (uint256) {
        if (token == NATIVE) return account.balance;
        return IERC20Minimal(token).balanceOf(account);
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }
}
