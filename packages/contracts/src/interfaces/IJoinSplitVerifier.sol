// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

/// @notice Groth16 verifier of the `JoinSplit(32, 24)` circuit in `packages/circuits`, on BLS12-381 (EIP-2537).
/// @dev `input` follows `PUBLIC_INPUTS` in `packages/circuits/src/joinsplit.ts`: root, nullifier[0..2],
///      commitment[0..4] (main outputs 0 to 3, then the fee output), publicAmount, publicAsset, publicAmountOut,
///      publicAssetOut, relayerFee, refund, feeAsset, extDataHash, domain, assocRoot, surplusP. The order is
///      provisional until the circuit is frozen for the ceremony (ADR-0030).
///      `proof` is A | B | C in EIP-2537 encoding (512 bytes). Returns false for any proof it does not accept.
interface IJoinSplitVerifier {
    function verifyProof(bytes calldata proof, uint256[20] calldata input) external view returns (bool);
}
