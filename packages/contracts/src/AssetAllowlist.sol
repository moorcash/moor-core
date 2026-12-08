// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

/// @title Fixed asset allowlist (prototype)
/// @notice The list is set once in the constructor and can never change: there is no owner and no setter. Only
///         plain ERC-20s belong here (ADR-0003). Adding an asset is a parameter change, and the process for making
///         one (who proposes, who approves, how it is announced) is an open decision. Until it is decided, the only
///         way to change the list is to deploy a new allowlist, which existing pools do not pick up on their own.
contract AssetAllowlist {
    address[] private _assets;
    mapping(address asset => bool) public isAllowed;

    error ZeroAddressAsset();
    error DuplicateAsset(address asset);
    error AssetWithoutCode(address asset);

    constructor(address[] memory assets_) {
        for (uint256 i; i < assets_.length; ++i) {
            address asset = assets_[i];
            if (asset == address(0)) revert ZeroAddressAsset();
            if (asset.code.length == 0) revert AssetWithoutCode(asset);
            if (isAllowed[asset]) revert DuplicateAsset(asset);
            isAllowed[asset] = true;
            _assets.push(asset);
        }
    }

    function assets() external view returns (address[] memory) {
        return _assets;
    }

    function assetCount() external view returns (uint256) {
        return _assets.length;
    }
}
