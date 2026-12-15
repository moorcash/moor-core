// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Pool} from "../../src/pool/Pool.sol";
import {RelayRouter} from "../../src/RelayRouter.sol";

/// @dev A Uniswap v3 pool's oracle surface that reports a constant tick for every window, or reverts like a pool
///      without enough history.
contract MockPriceOracle {
    address public token0;
    address public token1;
    int24 public tick;
    bool public tooYoung;

    constructor(address a, address b) {
        (token0, token1) = a < b ? (a, b) : (b, a);
    }

    function setTick(int24 tick_) external {
        tick = tick_;
    }

    function setTooYoung(bool tooYoung_) external {
        tooYoung = tooYoung_;
    }

    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory c, uint160[] memory l) {
        require(!tooYoung, "OLD");
        c = new int56[](secondsAgos.length);
        l = new uint160[](secondsAgos.length);
        for (uint256 i; i < secondsAgos.length; ++i) {
            c[i] = int56(tick) * (1_000_000 - int56(uint56(secondsAgos[i])));
        }
    }
}

/// @dev Stands in for the Pool at the router's call sites: pays the relayer fee to its caller from its own balance, as
///      the native vault does, and can be told to fail or to call back into the router.
contract MockRelayPool {
    bool public fail;
    address public reenter;

    receive() external payable {}

    function setFail(bool fail_) external {
        fail = fail_;
    }

    function setReenter(address router) external {
        reenter = router;
    }

    function transact(Pool.Transaction calldata txn, Pool.ExtData calldata extData, bytes[5] calldata ciphertexts)
        external
        payable
    {
        _pay(extData.relayerFee);
        if (reenter != address(0)) {
            (bool ok, bytes memory ret) = reenter.call(
                abi.encodeCall(RelayRouter.transact, (Pool(payable(address(this))), txn, extData, ciphertexts))
            );
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }

    function swap(
        Pool.Transaction calldata,
        Pool.ExtData calldata extData,
        Pool.SwapData calldata,
        bytes[5] calldata,
        bytes calldata
    ) external {
        _pay(extData.relayerFee);
    }

    function _pay(uint256 fee) private {
        require(!fail, "pool refused");
        if (fee != 0) {
            (bool ok,) = msg.sender.call{value: fee}("");
            require(ok, "pay failed");
        }
    }
}

/// @dev A relayer contract that refuses native coin, so the router's forward fails.
contract RefusingRelayer {
    function call(address target, bytes calldata data) external returns (bool ok, bytes memory ret) {
        (ok, ret) = target.call(data);
    }
}
