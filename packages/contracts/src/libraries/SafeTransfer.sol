// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";

/// @notice ERC-20 calls that accept tokens returning no value, reject calls to addresses with no code and pass a
///         token's revert reason through unchanged.
library SafeTransfer {
    error TokenCallFailed(address token);

    function safeTransfer(address token, address to, uint256 amount) internal {
        _call(token, abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
    }

    function safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        _call(token, abi.encodeCall(IERC20Minimal.transferFrom, (from, to, amount)));
    }

    /// @dev Sets an allowance on tokens that refuse to change a non-zero allowance to another non-zero value (USDT):
    ///      if the direct approve fails, it resets to zero and approves again.
    function forceApprove(address token, address spender, uint256 amount) internal {
        bytes memory approveCall = abi.encodeCall(IERC20Minimal.approve, (spender, amount));
        if (!_tryCall(token, approveCall)) {
            _call(token, abi.encodeCall(IERC20Minimal.approve, (spender, 0)));
            _call(token, approveCall);
        }
    }

    function _tryCall(address token, bytes memory data) private returns (bool) {
        if (token.code.length == 0) return false;
        (bool ok, bytes memory ret) = token.call(data);
        return ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool))));
    }

    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TokenCallFailed(token);
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok && ret.length != 0) {
            // Bubble up the token's own revert reason so callers see the real cause.
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TokenCallFailed(token);
    }
}
