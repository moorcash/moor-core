// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {BackingLedger} from "../../src/BackingLedger.sol";

/// @notice Test-only: exposes every internal ledger operation with no access control, so tests and the invariant
///         handler can drive the counters directly. Not a pool and not a model of one.
contract ExposedLedger is BackingLedger {
    function deposit(address asset, address from, uint256 amount) external nonReentrant returns (uint256) {
        return _pullDeposit(asset, from, amount);
    }

    function outflow(address asset, address to, uint256 amount) external nonReentrant {
        _pushOutflow(asset, to, amount);
    }

    function balanceSnapshot(address asset) external view returns (uint256) {
        return _balanceOf(asset);
    }

    /// @dev Calls a mutator without the guard, to show the ledger refuses it.
    function unguardedDeposit(address asset, address from, uint256 amount) external returns (uint256) {
        return _pullDeposit(asset, from, amount);
    }

    function executionReturn(address asset, uint256 balanceBefore) external nonReentrant returns (uint256) {
        return _recordExecutionReturn(asset, balanceBefore);
    }

    function recordClaimable(address asset, uint256 amount) external nonReentrant {
        _recordClaimable(asset, amount);
    }

    function recordClaimed(address asset, uint256 amount) external nonReentrant {
        _recordClaimed(asset, amount);
    }
}

/// @notice Test-only: inherits the ledger and adds nothing but a constructor deposit. Its external surface is
///         exactly what BackingLedger exposes, which is what the no-privileged-function tests probe.
contract BareLedger is BackingLedger {
    constructor(address asset, address from, uint256 amount) nonReentrant {
        _pullDeposit(asset, from, amount);
    }
}
