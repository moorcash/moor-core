// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

/// @title MOOR protocol fee schedule (prototype)
/// @notice Fixed rates from the master spec, in basis points. This library only states the rates; fee
///         calculation, rounding and collection are open decisions and are deliberately not implemented here.
library ProtocolFeeSchedule {
    uint16 internal constant BPS_DENOMINATOR = 10_000;

    uint16 internal constant PRIVATE_SWAP_BPS = 20;
    uint16 internal constant PRIVATE_SEND_BPS = 10;
    uint16 internal constant PRIVATE_RECEIVE_BPS = 0;
    uint16 internal constant DEPOSIT_BPS = 0;
    uint16 internal constant WITHDRAW_BPS = 0;
}
