// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

/// @notice Shape of the proof envelope every pool entry point will take (ADR-0005: envelopes start with
///         crypto_version and circuit_id, so a verifier rejects a proof made for another version or circuit).
/// @dev Both identifiers are opaque bytes32 values. How the off-chain labels map to them is not decided here.
struct ProofEnvelopeHeader {
    bytes32 cryptoVersion;
    bytes32 circuitId;
}

/// @notice The rest of the envelope. `publicInputs` and `proof` are opaque until the proof system, note format,
///         commitment, nullifier and owner construction are decided.
struct ProofEnvelope {
    ProofEnvelopeHeader header;
    bytes32[] publicInputs;
    bytes proof;
}

/// @title Shielded pool interface (prototype, no implementation)
/// @notice Interface only. There is deliberately no note logic, no commitment tree, no nullifier set, no fee
///         collection and no swap or batch execution in this repository: those depend on open decisions
///         (ADR-0005, ADR-0009, ADR-0010, ADR-0011). There is no admin, pause, freeze or withdraw-only entry point,
///         and an implementation must not add one (ADR-0002, master spec Part II section 5).
/// @dev An implementation keeps its funds in a `BackingLedger` and MUST mark every state-changing entry point
///      `nonReentrant`; the ledger's mutators revert with `NotInGuardedCall` when it does not.
interface IShieldedPool {
    event Deposited(address indexed asset, uint256 amount, ProofEnvelopeHeader header);
    event Withdrawn(address indexed asset, uint256 amount, ProofEnvelopeHeader header);

    error UnknownCircuit(bytes32 cryptoVersion, bytes32 circuitId);
    error InvalidProof();

    /// @notice Deposits `amount` of `asset`. The credited amount is the measured balance change (ADR-0002).
    function deposit(address asset, uint256 amount, ProofEnvelope calldata envelope) external;

    /// @notice Withdraws `amount` of `asset` to `recipient` against a proof. Users pay their own gas; there is no
    ///         relayer or gas refund path in the pool (ADR-0006).
    function withdraw(address asset, uint256 amount, address recipient, ProofEnvelope calldata envelope) external;

    /// @notice The verifier the pool pinned for a pair. A pool must pin verifiers at construction and never re-resolve
    ///         them from a mutable source.
    function verifierFor(bytes32 cryptoVersion, bytes32 circuitId) external view returns (address);
}
