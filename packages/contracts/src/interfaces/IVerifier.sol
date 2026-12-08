// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

/// @notice A proof verifier bound to exactly one (crypto_version, circuit_id) pair.
/// @dev The proof system, curve, hash and public-input layout are open decisions (ADR-0005), so the proof and its
///      public inputs are opaque here. A verifier must reject a proof whose envelope names any other pair.
interface IVerifier {
    function cryptoVersion() external view returns (bytes32);
    function circuitId() external view returns (bytes32);

    function verify(bytes32 cryptoVersion_, bytes32 circuitId_, bytes calldata proof, bytes32[] calldata publicInputs)
        external
        view
        returns (bool);
}
