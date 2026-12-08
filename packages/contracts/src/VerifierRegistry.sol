// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {IVerifier} from "./interfaces/IVerifier.sol";

/// @title Append-only verifier registry keyed by (crypto_version, circuit_id) (prototype)
/// @notice Each pair maps to one verifier contract, forever. Entries are never replaced or removed, so a new
///         cryptography version or circuit gets a new pair and a new verifier (ADR-0005). The registry holds no
///         funds and cannot pause, freeze or redirect anything.
/// @dev New pairs can be appended only by `registrar`, fixed at construction; `address(0)` means the constructor
///      entries are final. Who may hold that role, and how an append is proposed and announced, is an open
///      decision; a deployment that is not local should pass `address(0)` until it is decided. Because appends are
///      possible, a pool must copy the verifier address for each pair it accepts at its own construction and never
///      look it up here at proof time.
contract VerifierRegistry {
    struct Entry {
        bytes32 cryptoVersion;
        bytes32 circuitId;
        IVerifier verifier;
    }

    address public immutable registrar;

    mapping(bytes32 cryptoVersion => mapping(bytes32 circuitId => IVerifier)) private _verifiers;
    mapping(bytes32 cryptoVersion => mapping(bytes32 circuitId => bytes32)) public verifierCodeHash;
    Entry[] private _entries;

    event VerifierRegistered(
        bytes32 indexed cryptoVersion, bytes32 indexed circuitId, address indexed verifier, bytes32 codeHash
    );

    error NotRegistrar(address caller);
    error ZeroIdentifier();
    error VerifierWithoutCode(address verifier);
    error VerifierPairMismatch(bytes32 cryptoVersion, bytes32 circuitId, address verifier);
    error AlreadyRegistered(bytes32 cryptoVersion, bytes32 circuitId, address existing);
    error UnknownPair(bytes32 cryptoVersion, bytes32 circuitId);

    constructor(address registrar_, Entry[] memory initial) {
        registrar = registrar_;
        for (uint256 i; i < initial.length; ++i) {
            _register(initial[i].cryptoVersion, initial[i].circuitId, initial[i].verifier);
        }
    }

    function register(bytes32 cryptoVersion, bytes32 circuitId, IVerifier verifier) external {
        if (registrar == address(0) || msg.sender != registrar) revert NotRegistrar(msg.sender);
        _register(cryptoVersion, circuitId, verifier);
    }

    /// @notice Reverts for an unknown pair instead of falling back to any other verifier.
    function verifierOf(bytes32 cryptoVersion, bytes32 circuitId) public view returns (IVerifier verifier) {
        verifier = _verifiers[cryptoVersion][circuitId];
        if (address(verifier) == address(0)) revert UnknownPair(cryptoVersion, circuitId);
    }

    function isRegistered(bytes32 cryptoVersion, bytes32 circuitId) external view returns (bool) {
        return address(_verifiers[cryptoVersion][circuitId]) != address(0);
    }

    function entryCount() external view returns (uint256) {
        return _entries.length;
    }

    function entryAt(uint256 index) external view returns (Entry memory) {
        return _entries[index];
    }

    function _register(bytes32 cryptoVersion, bytes32 circuitId, IVerifier verifier) private {
        if (cryptoVersion == bytes32(0) || circuitId == bytes32(0)) revert ZeroIdentifier();
        address existing = address(_verifiers[cryptoVersion][circuitId]);
        if (existing != address(0)) revert AlreadyRegistered(cryptoVersion, circuitId, existing);
        if (address(verifier).code.length == 0) revert VerifierWithoutCode(address(verifier));
        if (verifier.cryptoVersion() != cryptoVersion || verifier.circuitId() != circuitId) {
            revert VerifierPairMismatch(cryptoVersion, circuitId, address(verifier));
        }

        bytes32 codeHash = address(verifier).codehash;
        _verifiers[cryptoVersion][circuitId] = verifier;
        verifierCodeHash[cryptoVersion][circuitId] = codeHash;
        _entries.push(Entry(cryptoVersion, circuitId, verifier));
        emit VerifierRegistered(cryptoVersion, circuitId, address(verifier), codeHash);
    }
}
