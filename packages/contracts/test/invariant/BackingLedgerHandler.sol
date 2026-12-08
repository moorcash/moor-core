// SPDX-License-Identifier: GPL-3.0-only
// PROTOTYPE - not independently reviewed, not for deployment; depends on open decisions
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ExposedLedger} from "../mocks/LedgerHarnesses.sol";
import {FeeOnTransferToken, MockERC20, ReentrantToken, ShrinkableToken} from "../mocks/MockTokens.sol";

/// @notice Drives the ledger with random valid operations plus over-limit and hostile-token attempts, and keeps an
///         independent model of `backed` and `claims` per asset (ADR-0002 test requirements). Hostile attempts
///         (fee-on-transfer deposits, outflows after an external balance cut, re-entrant callbacks) must revert and
///         leave the model unchanged; any that succeeds is counted. The chain id can switch mid-run, and the counters
///         must keep following the home chain.
contract BackingLedgerHandler is Test {
    ExposedLedger public immutable ledger;
    MockERC20[2] public tokens;

    mapping(address asset => uint256) public modelBacked;
    mapping(address asset => uint256) public modelClaims;
    uint256 public overdrawSucceeded;
    uint256 public overclaimSucceeded;
    uint256 public hostileSucceeded;

    FeeOnTransferToken public immutable feeOnTransfer = new FeeOnTransferToken();
    ShrinkableToken public immutable shrinkable = new ShrinkableToken();
    ReentrantToken public immutable reentrant = new ReentrantToken();
    bool public shrunk;

    address internal immutable user = makeAddr("handler-user");
    address internal immutable sink = makeAddr("handler-sink");

    constructor(ExposedLedger ledger_, MockERC20 a, MockERC20 b) {
        ledger = ledger_;
        tokens[0] = a;
        tokens[1] = b;
    }

    function _token(uint256 seed) internal view returns (MockERC20) {
        return tokens[seed % 2];
    }

    function deposit(uint256 seed, uint256 amount) external {
        MockERC20 t = _token(seed);
        amount = bound(amount, 1, 1e30);
        t.mint(user, amount);
        vm.startPrank(user);
        t.approve(address(ledger), amount);
        vm.stopPrank();
        ledger.deposit(address(t), user, amount);
        modelBacked[address(t)] += amount;
    }

    function outflow(uint256 seed, uint256 amount) external {
        MockERC20 t = _token(seed);
        uint256 available = modelBacked[address(t)] - modelClaims[address(t)];
        if (available == 0) return;
        amount = bound(amount, 1, available);
        ledger.outflow(address(t), sink, amount);
        modelBacked[address(t)] -= amount;
    }

    function executionReturn(uint256 seed, uint256 amount) external {
        MockERC20 t = _token(seed);
        amount = bound(amount, 0, 1e30);
        uint256 before = ledger.balanceSnapshot(address(t));
        t.mint(address(ledger), amount);
        ledger.executionReturn(address(t), before);
        modelBacked[address(t)] += amount;
    }

    function recordClaimable(uint256 seed, uint256 amount) external {
        MockERC20 t = _token(seed);
        uint256 room = modelBacked[address(t)] - modelClaims[address(t)];
        amount = bound(amount, 0, room);
        ledger.recordClaimable(address(t), amount);
        modelClaims[address(t)] += amount;
    }

    function recordClaimed(uint256 seed, uint256 amount) external {
        MockERC20 t = _token(seed);
        amount = bound(amount, 0, modelClaims[address(t)]);
        ledger.recordClaimed(address(t), amount);
        modelClaims[address(t)] -= amount;
    }

    /// @dev Unrecorded transfers into the pool raise the balance but never the backing.
    function donate(uint256 seed, uint256 amount) external {
        _token(seed).mint(address(ledger), bound(amount, 0, 1e30));
    }

    /// @dev Stands in for a forged proof asking for more than the unclaimed backing. Must always revert.
    function attemptOverdraw(uint256 seed, uint256 excess) external {
        MockERC20 t = _token(seed);
        uint256 available = modelBacked[address(t)] - modelClaims[address(t)];
        uint256 amount = available + bound(excess, 1, 1e30);
        try ledger.outflow(address(t), sink, amount) {
            ++overdrawSucceeded;
        } catch {}
    }

    function attemptFeeOnTransferDeposit(uint256 amount) external {
        amount = bound(amount, 100, 1e30);
        _fund(feeOnTransfer, amount);
        try ledger.deposit(address(feeOnTransfer), user, amount) {
            ++hostileSucceeded;
        } catch {}
    }

    /// @dev Backs some value, cuts the ledger's balance from outside once, then keeps trying to move value. After
    ///      the cut every change to that asset must revert, so its counters stay at the modelled value.
    function attemptOutflowAfterShrink(uint256 amount, uint256 cut, uint256 out) external {
        if (!shrunk) {
            amount = bound(amount, 2, 1e30);
            _fund(shrinkable, amount);
            ledger.deposit(address(shrinkable), user, amount);
            modelBacked[address(shrinkable)] += amount;
            shrinkable.shrink(address(ledger), bound(cut, 1, amount));
            shrunk = true;
        }
        uint256 backedNow = modelBacked[address(shrinkable)];
        try ledger.outflow(address(shrinkable), sink, bound(out, 1, backedNow)) {
            ++hostileSucceeded;
        } catch {}
        _fund(shrinkable, 1);
        try ledger.deposit(address(shrinkable), user, 1) {
            ++hostileSucceeded;
        } catch {}
    }

    /// @dev A token whose transfer calls back into the ledger; the guard must stop the inner call and the deposit.
    function attemptReentrantDeposit(uint256 seed, uint256 amount) external {
        amount = bound(amount, 1, 1e30);
        _fund(reentrant, amount);
        bytes memory callback = seed % 2 == 0
            ? abi.encodeCall(ExposedLedger.outflow, (address(_token(seed)), sink, 1))
            : abi.encodeCall(ExposedLedger.recordClaimable, (address(_token(seed)), 1));
        reentrant.arm(address(ledger), callback);
        try ledger.deposit(address(reentrant), user, amount) {
            ++hostileSucceeded;
        } catch {}
        reentrant.arm(address(0), "");
    }

    /// @dev Stands in for a fork that changes the chain id. Counters are keyed by the deployment chain, so every
    ///      later operation must still see the same backing.
    function switchChainId(uint256 chainId) external {
        vm.chainId(bound(chainId, 1, type(uint64).max));
    }

    function _fund(MockERC20 t, uint256 amount) internal {
        t.mint(user, amount);
        vm.prank(user);
        t.approve(address(ledger), amount);
    }

    function attemptOverclaim(uint256 seed, uint256 excess) external {
        MockERC20 t = _token(seed);
        uint256 room = modelBacked[address(t)] - modelClaims[address(t)];
        try ledger.recordClaimable(address(t), room + bound(excess, 1, 1e30)) {
            ++overclaimSucceeded;
        } catch {}
    }
}
