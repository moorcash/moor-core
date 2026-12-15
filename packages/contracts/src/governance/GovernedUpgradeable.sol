// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

/// @title GovernedUpgradeable: a UUPS implementation only the MOOR Governance contract can upgrade (ADR-0046 G1)
/// @notice Every MOOR contract that holds or routes user funds (Pool, each Vault, RelayerRegistry, RelayRouter) runs
///         behind an ERC-1967 proxy whose implementation is replaced by `upgradeToAndCall`, which only `governance()`
///         may call. Governance acts only through a proposal that passed a token-holder vote and then waited out its
///         timelock (`Governance`). No person, multisig or other contract holds this right.
/// @dev State lives in ERC-7201 namespaces, never in sequential slots, so a new implementation cannot shift it. The
///      constructor disables initializers, so the implementation contract itself can never be initialized or taken.
abstract contract GovernedUpgradeable is Initializable, UUPSUpgradeable {
    /// @custom:storage-location erc7201:moor.storage.Governed
    struct GovernedStorage {
        address governance;
    }

    /// @dev keccak256(abi.encode(uint256(keccak256("moor.storage.Governed")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant GOVERNED_STORAGE = 0x609a90b58b4e1563d499d3d31758d0572f0c14161d3aad93c5796fb55c12f400;

    error NotGovernance(address caller);
    error InvalidGovernance(address governance);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice The only address that may upgrade this contract: the MOOR Governance contract.
    function governance() public view returns (address) {
        return _governedStorage().governance;
    }

    function __Governed_init(address governance_) internal onlyInitializing {
        if (governance_.code.length == 0) revert InvalidGovernance(governance_);
        _governedStorage().governance = governance_;
    }

    function _authorizeUpgrade(address) internal view override {
        if (msg.sender != _governedStorage().governance) revert NotGovernance(msg.sender);
    }

    function _governedStorage() private pure returns (GovernedStorage storage $) {
        assembly ("memory-safe") {
            $.slot := GOVERNED_STORAGE
        }
    }
}
