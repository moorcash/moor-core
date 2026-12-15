// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Governance} from "../../src/governance/Governance.sol";
import {IGovernanceToken} from "../../src/interfaces/IGovernanceToken.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {RelayRouter} from "../../src/RelayRouter.sol";
import {RelayerRegistry} from "../../src/RelayerRegistry.sol";
import {MockERC20} from "./MockTokens.sol";

/// @notice Test-only MOOR stand-in: an open-minting ERC-20 that reports its supply.
contract MockGovernanceToken is MockERC20 {
    uint256 public totalSupply;

    function mintSupply(address to, uint256 amount) external {
        totalSupply += amount;
        this.mint(to, amount);
    }
}

/// @notice Borrows tokens, locks them, votes and tries to give them back in the same transaction, as a flash loan
///         would have to.
contract FlashVoter {
    function borrowVoteAndRepay(Governance governance, MockGovernanceToken token, uint256 id, uint256 amount) external {
        token.mintSupply(address(this), amount);
        token.approve(address(governance), amount);
        governance.lock(amount);
        governance.castVote(id, true);
        governance.unlock(IGovernanceToken(address(token)), amount);
    }
}

/// @notice A target that records the caller of each call, to see what a proposal executes.
contract CallRecorder {
    address public lastCaller;
    uint256 public calls;

    function record() external {
        lastCaller = msg.sender;
        ++calls;
    }

    function fail() external pure {
        revert("recorder failed");
    }
}

contract PoolV2 is Pool {
    function version() external pure returns (uint256) {
        return 2;
    }
}

contract VaultV2 is Vault {
    function version() external pure returns (uint256) {
        return 2;
    }
}

contract RelayerRegistryV2 is RelayerRegistry {
    function version() external pure returns (uint256) {
        return 2;
    }
}

contract RelayRouterV2 is RelayRouter {
    function version() external pure returns (uint256) {
        return 2;
    }
}

/// @notice Not a UUPS implementation: an upgrade to it must be refused, or the proxy could never be upgraded again.
contract NotUpgradeable {
    function version() external pure returns (uint256) {
        return 0;
    }
}
