// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IUniswapV3PoolOracle} from "./interfaces/IUniswapV3PoolOracle.sol";
import {TwapQuote} from "./libraries/TwapQuote.sol";
import {Pool} from "./pool/Pool.sol";
import {GovernedUpgradeable} from "./governance/GovernedUpgradeable.sol";

interface IStakeBurner {
    function burnFor(address relayer, uint256 amount) external;
}

/// @title RelayRouter: relayed Pool transactions that burn part of the relayer's stake (ADR-0043 F3)
/// @notice A relayer sends a user's Pool transaction through this router instead of to the Pool. The router burns, from
///         the relayer's stake in the registry, MOOR worth `burnBps` of the relayer fee (priced by the MOOR/WETH
///         Uniswap v3 time-weighted average over `twapWindow`), then submits the transaction. The Pool pays the relayer
///         fee to its caller, this router, which forwards everything it received to the relayer in the same call.
///
///         The Pool is unchanged and binds no relayer, so a transaction sent to it directly pays no burn; the burn
///         binds the relayers the app offers, which send through here. Any Pool address is accepted: a call to
///         something that is not a MOOR Pool burns the caller's own stake and pays it nothing.
/// @dev Deployed as an ERC-1967 proxy while the RelayerRegistry is initialized; that registry is the only contract
///      that will take its burns. No owner, admin, pause or setter; every parameter is set once, at initialization.
///      Only the MOOR Governance contract can upgrade it, after a passed token-holder vote and its timelock
///      (ADR-0046). Holds native coin only within a relay.
contract RelayRouter is GovernedUpgradeable {
    /// @custom:storage-location erc7201:moor.storage.RelayRouter
    struct RouterStorage {
        IStakeBurner registry;
        IUniswapV3PoolOracle priceOracle;
        address stakeToken;
        address wrappedNative;
        uint16 burnBps;
        uint32 twapWindow;
    }

    uint256 internal constant BPS = 10_000;
    /// @dev keccak256(abi.encode(uint256(keccak256("moor.storage.RelayRouter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ROUTER_STORAGE = 0xa5a736c4f7f792ea245a9cbf1a754c74717bf85cdd7c20ea8462e61993c3fc00;

    /// @dev Transient (EIP-1153): set for the duration of a relay, which is also the only time native coin may arrive.
    bool private transient _entered;

    event Relayed(address indexed relayer, address indexed pool, uint256 relayerFee, uint256 burned);

    error Reentrancy();
    error UnexpectedNative();
    error ForwardFailed(address relayer);

    modifier relay() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    /// @dev Called through the proxy's constructor by the registry while it is initialized.
    function initialize(
        IStakeBurner registry_,
        IUniswapV3PoolOracle priceOracle_,
        address stakeToken_,
        address wrappedNative_,
        uint16 burnBps_,
        uint32 twapWindow_,
        address governance_
    ) external initializer {
        __Governed_init(governance_);
        RouterStorage storage $ = _routerStorage();
        $.registry = registry_;
        $.priceOracle = priceOracle_;
        $.stakeToken = stakeToken_;
        $.wrappedNative = wrappedNative_;
        $.burnBps = burnBps_;
        $.twapWindow = twapWindow_;
    }

    /// @notice The registry whose stake this router burns.
    function registry() external view returns (IStakeBurner) {
        return _routerStorage().registry;
    }

    /// @notice The MOOR/WETH Uniswap v3 pool the burn is priced by.
    function priceOracle() external view returns (IUniswapV3PoolOracle) {
        return _routerStorage().priceOracle;
    }

    function stakeToken() external view returns (address) {
        return _routerStorage().stakeToken;
    }

    function wrappedNative() external view returns (address) {
        return _routerStorage().wrappedNative;
    }

    /// @notice Share of each relayer fee burned, in basis points.
    function burnBps() external view returns (uint16) {
        return _routerStorage().burnBps;
    }

    /// @notice Seconds the time-weighted price averages over.
    function twapWindow() external view returns (uint32) {
        return _routerStorage().twapWindow;
    }

    /// @notice A relayed deposit-free `Pool.transact` (private send or withdrawal).
    function transact(
        Pool pool,
        Pool.Transaction calldata txn,
        Pool.ExtData calldata extData,
        bytes[5] calldata ciphertexts
    ) external relay {
        uint256 burned = _burn(extData.relayerFee);
        uint256 before = address(this).balance;
        pool.transact(txn, extData, ciphertexts);
        _forward(pool, before, extData.relayerFee, burned);
    }

    /// @notice A relayed `Pool.swap`.
    function swap(
        Pool pool,
        Pool.Transaction calldata txn,
        Pool.ExtData calldata extData,
        Pool.SwapData calldata swapData,
        bytes[5] calldata ciphertexts,
        bytes calldata surplusCiphertext
    ) external relay {
        uint256 burned = _burn(extData.relayerFee);
        uint256 before = address(this).balance;
        pool.swap(txn, extData, swapData, ciphertexts, surplusCiphertext);
        _forward(pool, before, extData.relayerFee, burned);
    }

    /// @notice MOOR burned for a relayer fee of `relayerFee` wei at the current time-weighted price.
    function burnAmount(uint256 relayerFee) public view returns (uint256) {
        RouterStorage storage $ = _routerStorage();
        uint256 feeShare = relayerFee * $.burnBps / BPS;
        if (feeShare == 0) return 0;
        int24 tick = TwapQuote.meanTick($.priceOracle, $.twapWindow);
        // relayerFee is at most the Pool's 2^128 - 1 cap, so the share fits.
        return TwapQuote.quoteAtTick(tick, uint128(feeShare), $.wrappedNative, $.stakeToken);
    }

    /// @dev Native coin arrives only from the Pool's native vault paying the relayer fee during a relay.
    receive() external payable {
        if (!_entered) revert UnexpectedNative();
    }

    function _burn(uint256 relayerFee) private returns (uint256 burned) {
        burned = burnAmount(relayerFee);
        if (burned != 0) _routerStorage().registry.burnFor(msg.sender, burned);
    }

    function _forward(Pool pool, uint256 before, uint256 relayerFee, uint256 burned) private {
        uint256 received = address(this).balance - before;
        if (received != 0) {
            (bool ok,) = msg.sender.call{value: received}("");
            if (!ok) revert ForwardFailed(msg.sender);
        }
        emit Relayed(msg.sender, address(pool), relayerFee, burned);
    }

    function _routerStorage() private pure returns (RouterStorage storage $) {
        assembly ("memory-safe") {
            $.slot := ROUTER_STORAGE
        }
    }
}
