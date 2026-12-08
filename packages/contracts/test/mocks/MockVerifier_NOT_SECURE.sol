// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {IVerifier} from "../../src/interfaces/IVerifier.sol";

/// @notice MOCK_NOT_PRIVATE, NOT SECURE, TESTS ONLY. Returns a fixed answer for its own pair without checking the
///         proof. Lives under test/ so it never reaches src/ or the exported ABIs, and refuses to deploy on any chain
///         other than the local test chain.
contract MockVerifier_NOT_SECURE is IVerifier {
    string public constant LABEL = "MOCK_NOT_PRIVATE";
    uint256 private constant LOCAL_CHAIN_ID = 31_337;

    bytes32 public immutable cryptoVersion;
    bytes32 public immutable circuitId;
    bool public immutable answer;

    error MockOutsideLocalChain(uint256 chainId);

    constructor(bytes32 cryptoVersion_, bytes32 circuitId_, bool answer_) {
        if (block.chainid != LOCAL_CHAIN_ID) revert MockOutsideLocalChain(block.chainid);
        cryptoVersion = cryptoVersion_;
        circuitId = circuitId_;
        answer = answer_;
    }

    function verify(bytes32 cryptoVersion_, bytes32 circuitId_, bytes calldata, bytes32[] calldata)
        external
        view
        returns (bool)
    {
        return cryptoVersion_ == cryptoVersion && circuitId_ == circuitId && answer;
    }
}
