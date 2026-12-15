// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {ISanctionsOracle} from "../../src/interfaces/ISanctionsOracle.sol";

/// @notice TEST ONLY. A sanctions list the test edits, shaped like the Chainalysis Sanctions Oracle.
contract MockSanctionsOracle is ISanctionsOracle {
    mapping(address => bool) public listed;
    bool public listEveryone;

    function setListed(address addr, bool value) external {
        listed[addr] = value;
    }

    function setListEveryone(bool value) external {
        listEveryone = value;
    }

    function isSanctioned(address addr) external view returns (bool) {
        return listEveryone || listed[addr];
    }
}

/// @notice TEST ONLY. An oracle whose every call reverts.
contract RevertingSanctionsOracle {
    function isSanctioned(address) external pure returns (bool) {
        revert("oracle down");
    }
}

/// @notice TEST ONLY. An oracle that answers with no data at all.
contract SilentSanctionsOracle {
    fallback() external {}
}

/// @notice TEST ONLY. An oracle that burns every unit of gas it is given.
contract GasBurningSanctionsOracle {
    function isSanctioned(address) external pure returns (bool) {
        while (true) {}
    }
}
