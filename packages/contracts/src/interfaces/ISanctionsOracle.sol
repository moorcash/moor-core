// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

/// @notice An onchain sanctions list, as the Chainalysis Sanctions Oracle exposes it.
interface ISanctionsOracle {
    function isSanctioned(address addr) external view returns (bool);
}
