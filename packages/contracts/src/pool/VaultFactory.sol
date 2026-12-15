// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {BeaconProxy} from "@openzeppelin/contracts/proxy/beacon/BeaconProxy.sol";
import {ISwapRouter02} from "../interfaces/ISwapRouter02.sol";
import {IWETH9} from "../interfaces/IWETH9.sol";
import {Vault} from "./Vault.sol";

/// @title VaultFactory: deploys a Pool's vaults (ADR-0047)
/// @notice Every vault is a beacon proxy on one beacon, whose owner is the MOOR Governance contract, so one passed
///         vote upgrades every vault at once however many tokens have one (ADR-0046, ADR-0047). The Pool calls
///         `createVault` while it is initialized, for the native coin and its listed tokens, and later the first time
///         a token is deposited or is a swap's output. A vault's pool is whoever called this factory, so a vault made
///         by anyone else is never one the Pool uses.
///
///         Vaults are deployed with CREATE2, so `vaultAddress` gives a vault's address before it exists: a depositor
///         approves that address, and the deposit that creates the vault pulls the tokens in the same transaction.
/// @dev Holds no state and no funds; it lives outside the Pool only because the Pool has no bytecode to spare for the
///      proxy's creation code. A token must be a contract that answers `balanceOf` with one word, which turns away
///      plain accounts and most non-tokens; it says nothing about whether the token is honest (see ADR-0047).
contract VaultFactory {
    /// @notice The beacon every vault reads its implementation from.
    address public immutable beacon;

    event VaultCreated(address indexed pool, address indexed token, address vault);

    error InvalidBeacon();
    error InvalidToken(address token);

    constructor(address beacon_) {
        if (beacon_.code.length == 0) revert InvalidBeacon();
        beacon = beacon_;
    }

    /// @notice Deploys a vault for `token` (`address(0)`: the native coin) whose pool is the caller.
    function createVault(address token, uint256 depositCap, ISwapRouter02 swapRouter, IWETH9 wrappedNative)
        external
        returns (Vault vault)
    {
        if (token != address(0) && !_looksLikeToken(token)) revert InvalidToken(token);
        vault = Vault(
            payable(address(
                    new BeaconProxy{salt: _salt(msg.sender, token)}(
                        beacon, _init(msg.sender, token, depositCap, swapRouter, wrappedNative)
                    )
                ))
        );
        emit VaultCreated(msg.sender, token, address(vault));
    }

    /// @notice Where `createVault` puts, or put, the vault `pool` asks for with these arguments. A Pool creates a vault
    ///         on first use with `depositCap` = 2^128 - 1 and its own router and wrapped native coin.
    function vaultAddress(
        address pool,
        address token,
        uint256 depositCap,
        ISwapRouter02 swapRouter,
        IWETH9 wrappedNative
    ) external view returns (address) {
        bytes memory creationCode = abi.encodePacked(
            type(BeaconProxy).creationCode,
            abi.encode(beacon, _init(pool, token, depositCap, swapRouter, wrappedNative))
        );
        bytes32 digest =
            keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(pool, token), keccak256(creationCode)));
        return address(uint160(uint256(digest)));
    }

    function _salt(address pool, address token) private pure returns (bytes32) {
        return keccak256(abi.encode(pool, token));
    }

    function _init(address pool, address token, uint256 depositCap, ISwapRouter02 swapRouter, IWETH9 wrappedNative)
        private
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(Vault.initialize, (pool, token, depositCap, swapRouter, wrappedNative));
    }

    function _looksLikeToken(address token) private view returns (bool) {
        if (token.code.length == 0) return false;
        (bool ok, bytes memory answer) =
            token.staticcall{gas: 100_000}(abi.encodeWithSelector(0x70a08231, address(this)));
        return ok && answer.length == 32;
    }
}
