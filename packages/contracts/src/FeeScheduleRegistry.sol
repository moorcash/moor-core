// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {ProtocolFeeSchedule} from "./ProtocolFeeSchedule.sol";

/// @title Read-only view of the MOOR protocol fee schedule (prototype)
/// @notice Has no owner, no setters and holds no funds: rates can only change by deploying new code after a
///         recorded ruling. Not a fee engine; fee collection is out of scope for Phase A, and no admissible way
///         to collect the Private Send fee exists yet (ADR-0011). Network gas and relayer fees are never part of
///         this schedule (ADR-0006).
contract FeeScheduleRegistry {
    enum Activity {
        PrivateSwap,
        PrivateSend,
        PrivateReceive,
        Deposit,
        Withdraw
    }

    function protocolFeeBps(Activity activity) external pure returns (uint16) {
        if (activity == Activity.PrivateSwap) return ProtocolFeeSchedule.PRIVATE_SWAP_BPS;
        if (activity == Activity.PrivateSend) return ProtocolFeeSchedule.PRIVATE_SEND_BPS;
        if (activity == Activity.PrivateReceive) return ProtocolFeeSchedule.PRIVATE_RECEIVE_BPS;
        if (activity == Activity.Deposit) return ProtocolFeeSchedule.DEPOSIT_BPS;
        return ProtocolFeeSchedule.WITHDRAW_BPS;
    }

    function bpsDenominator() external pure returns (uint16) {
        return ProtocolFeeSchedule.BPS_DENOMINATOR;
    }
}
