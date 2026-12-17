// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {UpgradeableBeacon} from "@openzeppelin/contracts/proxy/beacon/UpgradeableBeacon.sol";
import {ISwapRouter02} from "../../src/interfaces/ISwapRouter02.sol";
import {IWETH9} from "../../src/interfaces/IWETH9.sol";
import {Governance} from "../../src/governance/Governance.sol";
import {Pool} from "../../src/pool/Pool.sol";
import {Vault} from "../../src/pool/Vault.sol";
import {Deploy} from "../helpers/Deploy.sol";
import {MockERC20} from "../mocks/MockTokens.sol";

/// @notice Stands in for the Pool (it deploys both vaults, so it is their pool) and moves them with random valid
///         deposits, payouts, fee accruals and sweeps, keeping its own sums. Inputs are bounded so every call is
///         valid: under `fail_on_revert` a revert here is a bug in the vault. Each action also checks the counter it
///         must not touch.
contract VaultHandler is Test {
    uint256 internal constant CAP = 1e30;

    MockERC20 public immutable token;
    /// @dev An uninitialized Pool implementation, only for its `depositFee`.
    Pool internal immutable fees;
    Vault public immutable tokenVault;
    Vault public immutable nativeVault;

    uint256 public tokenIn;
    uint256 public tokenOut;
    uint256 public nativeIn;
    uint256 public nativeOut;
    uint256 public tokenFeesAccrued;
    uint256 public tokenFeesSwept;
    uint256 public nativeFeesAccrued;
    uint256 public nativeFeesSwept;

    constructor(MockERC20 token_) {
        token = token_;
        fees = new Pool();
        // No swaps here: the swap path is covered with real proofs in PoolSwap.t.sol.
        address governance = address(new Governance(address(this)));
        address beacon = address(new UpgradeableBeacon(address(new Vault()), governance));
        tokenVault = Deploy.vault(beacon, address(token_), CAP, ISwapRouter02(address(0)), IWETH9(address(0)));
        nativeVault = Deploy.vault(beacon, address(0), CAP, ISwapRouter02(address(0)), IWETH9(address(0)));
    }

    /// @dev A deposit as the Pool settles it: all of E in, then the deposit fee moved from `backed` to `accruedFees`.
    function depositToken(uint256 amount, uint256 fromSeed) external {
        amount = bound(amount, 1, 1e27);
        address from = _account(fromSeed);
        token.mint(from, amount);
        vm.prank(from);
        token.approve(address(tokenVault), amount);
        tokenVault.depositToken(from, amount);
        tokenIn += amount;
        uint256 fee = fees.depositFee(amount);
        if (fee != 0) {
            tokenVault.accrueFee(fee);
            tokenFeesAccrued += fee;
        }
    }

    function depositNative(uint256 amount, uint256 fromSeed) external {
        amount = bound(amount, 1, 1e27);
        vm.deal(address(this), amount);
        nativeVault.depositNative{value: amount}(_account(fromSeed));
        nativeIn += amount;
        uint256 fee = fees.depositFee(amount);
        if (fee != 0) {
            nativeVault.accrueFee(fee);
            nativeFeesAccrued += fee;
        }
    }

    /// @dev One withdrawal-shaped settlement, as the Pool does it: the recipient's amount paid and the MOOR fee
    ///      accrued in the token vault, then a relayer fee and a refund paid and the fee-lane MOOR fee accrued in the
    ///      native vault. Payouts must leave `accruedFees` as it was plus what this settlement accrued.
    function withdraw(uint256 amount, uint256 fee, uint256 relayerFee, uint256 refund, uint256 laneFee, uint256 seed)
        external
    {
        uint256 tokenBacked = tokenVault.backed();
        if (tokenBacked >= 2) {
            uint256 feesBefore = tokenVault.accruedFees();
            amount = bound(amount, 1, tokenBacked - 1);
            fee = bound(fee, 1, tokenBacked - amount);
            tokenVault.pay(_account(seed), amount);
            assertEq(tokenVault.accruedFees(), feesBefore);
            tokenVault.accrueFee(fee);
            tokenOut += amount;
            tokenFeesAccrued += fee;
        }
        uint256 nativeBacked = nativeVault.backed();
        if (nativeBacked >= 3) {
            uint256 feesBefore = nativeVault.accruedFees();
            relayerFee = bound(relayerFee, 1, nativeBacked - 2);
            refund = bound(refund, 1, nativeBacked - relayerFee - 1);
            laneFee = bound(laneFee, 1, nativeBacked - relayerFee - refund);
            nativeVault.pay(_account(seed >> 8), relayerFee);
            nativeVault.pay(_account(seed >> 16), refund);
            assertEq(nativeVault.accruedFees(), feesBefore);
            nativeVault.accrueFee(laneFee);
            nativeOut += relayerFee + refund;
            nativeFeesAccrued += laneFee;
        }
    }

    /// @dev Anyone may sweep; the caller here is a random account. A sweep never moves `backed`.
    function sweep(uint256 callerSeed) external {
        address caller = _account(callerSeed);
        uint256 tokenBacked = tokenVault.backed();
        uint256 nativeBacked = nativeVault.backed();
        vm.prank(caller);
        tokenFeesSwept += tokenVault.sweepFees();
        vm.prank(caller);
        nativeFeesSwept += nativeVault.sweepFees();
        assertEq(tokenVault.backed(), tokenBacked);
        assertEq(nativeVault.backed(), nativeBacked);
        assertEq(tokenVault.accruedFees(), 0);
        assertEq(nativeVault.accruedFees(), 0);
    }

    /// @dev Plain accounts well above the precompile range, so a native payout never reverts.
    function _account(uint256 seed) internal pure returns (address) {
        return address(uint160(0x10000 + seed % 64));
    }

    receive() external payable {}
}
