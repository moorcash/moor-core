// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IJoinSplitVerifier} from "../interfaces/IJoinSplitVerifier.sol";
import {IncrementalMerkleTree} from "../libraries/IncrementalMerkleTree.sol";
import {MerkleZeros} from "../libraries/MerkleZeros.sol";
import {Vault} from "./Vault.sol";

/// @title Pool: the one shielded pool of a chain (P1: deposit, private send, withdrawal)
/// @notice Checks every join-split proof and keeps the shared state: one depth-32 note tree, every root it ever had,
///         and the set of spent nullifiers. It holds no funds. Each asset sits in its own `Vault`, deployed by this
///         Pool's constructor, and only this Pool can tell a vault to take a deposit or pay out.
///
///         One circuit for every action (ADR-0022 D7). The main lane moves one asset; the native-coin fee lane pays
///         the relayer fee to whoever submits the transaction (binding ANY, ADR-0017) and the refund to the recipient,
///         both from the native-coin vault (ADR-0022 D8).
///
///         The 0.10% MOOR fee is due on every coin that leaves the pool to a 0x address, on the amount entered E (the
///         fee included, ADR-0019 R1), rounded to the nearest base unit with halves up (ADR-0025):
///         - `moorFee`, main lane, withdrawals only: E = |extAmount| + moorFee, plus relayerFee + refund when the main
///           lane is the native coin, since those leave in the same coin;
///         - `feeLaneMoorFee`, fee lane, native coin: E_fee = relayerFee + refund + feeLaneMoorFee, except on a
///           native-coin withdrawal, where it must be zero because the main lane's E already counts those coins.
///         A deposit or a send to a MOOR address pays nothing on the main lane; if relayed, it pays the fee-lane fee on
///         its relayer fee. Fees are not sent out here: each vault keeps them in `accruedFees` until anyone calls its
///         `sweepFees`, so a frozen fee recipient cannot block a withdrawal.
///
///         Not private by itself: deposits and withdrawals show their asset, amount and address; a relayed send shows
///         its relayer fee. A Pool on the UNSAFE test verifier must never hold value.
/// @dev No owner, admin, pause, freeze, seizure, upgrade or recovery path (master spec Part II section 5, ADR-0002).
///      The verifier, the vault list, every deposit cap, the fee-lane caps, the domain and the fee rule are fixed at
///      deployment; a new version is a new deployment. The circuit's public inputs (PUBLIC_INPUTS in
///      `packages/circuits/src/joinsplit.ts`) are built here: `publicAmount` from ExtData by the fee rule,
///      `publicAsset` from the vault's token, `feeAsset` and `domain` from this deployment, `extDataHash` =
///      keccak256(abi.encode(extData)) mod r; `relayerFee`, `refund` and `feeLaneMoorFee` are copied from ExtData
///      after the checks below.
contract Pool {
    using IncrementalMerkleTree for IncrementalMerkleTree.Tree;

    /// @notice Data the proof binds through `extDataHash` (ADR-0024 C4). Field order is the order of `ExtData` in
    ///         `packages/circuits/src/ext-data.ts`; every field is static, so abi.encode gives 12 words.
    struct ExtData {
        /// Withdrawal recipient; zero for a deposit or a private send.
        address recipient;
        /// Always zero: whoever submits the transaction receives the relayer fee (ADR-0017).
        address relayer;
        /// Positive: deposit. Negative: amount the recipient receives. Zero: private send.
        int256 extAmount;
        /// Native coin, from the fee lane, to `msg.sender`.
        uint256 relayerFee;
        /// Native coin, from the fee lane, to `recipient`; withdrawals only.
        uint256 refund;
        /// MOOR fee in the main lane's asset, from the main lane; zero unless withdrawing.
        uint256 moorFee;
        /// MOOR fee in the native coin on `relayerFee + refund`, from the fee lane; zero on a native-coin withdrawal.
        uint256 feeLaneMoorFee;
        /// Last block timestamp at which the transaction is accepted.
        uint256 deadline;
        /// Token of the main lane's vault, `address(0)` for the native coin; must be zero for a private send.
        address token;
        /// keccak256 of each output ciphertext: main outputs, then the fee output.
        bytes32[3] ciphertextHashes;
    }

    /// @notice One join-split. `proof` is A | B | C in EIP-2537 encoding (512 bytes).
    struct Transaction {
        bytes proof;
        uint256 root;
        uint256[3] nullifiers;
        uint256[3] commitments;
    }

    /// @notice Order r of the BLS12-381 scalar field.
    uint256 public constant FIELD_SIZE = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;
    /// @notice Note values and public amounts are u128 (ADR-0022 D5).
    uint256 public constant MAX_AMOUNT = type(uint128).max;
    /// @notice 0.10% of the amount entered (ADR-0017, ADR-0019 R1).
    uint256 public constant MOOR_FEE_BPS = 10;
    uint256 private constant BPS = 10_000;
    uint8 private constant CHAIN_FAMILY_EVM = 1;
    uint256 private constant LOW_248_BITS = (1 << 248) - 1;

    IJoinSplitVerifier public immutable verifier;
    Vault public immutable nativeVault;
    /// @notice Domain value D of this pool (`domainValue` in `packages/circuits/src/note.ts`): chain family EVM, the
    ///         deployment chain id and pool id = this contract's address left-padded to 32 bytes.
    uint256 public immutable domain;
    /// @notice asset_id of the native coin (token address zero) on this chain, the fee lane's asset.
    uint256 public immutable feeAsset;
    /// @notice Chain id the domain and asset ids were computed for.
    uint256 public immutable deploymentChainId;
    /// @notice Largest relayer fee one transaction may pay, in wei.
    /// @dev A sanity bound: the relayer fee pays the MOOR fee like any coin leaving the pool, but it is meant to cover
    ///      gas, and under binding ANY the submitter can be the user's own fresh address.
    uint256 public immutable maxRelayerFee;
    /// @notice Largest refund one withdrawal may pay, in wei (gas money for a fresh recipient address). Zero turns
    ///         refunds off, as an explicit deployment choice.
    uint256 public immutable maxRefund;

    mapping(address token => Vault) private _vaults;
    address[] private _tokens;
    mapping(uint256 root => bool) public isKnownRoot;
    mapping(uint256 nullifier => bool) public isSpent;
    IncrementalMerkleTree.Tree private _tree;

    /// @dev Transient (EIP-1153): set only for the duration of `transact`.
    bool private transient _entered;

    event NullifierSpent(uint256 indexed nullifier);
    /// @notice One per output note, in output order: main outputs, then the fee output.
    event NoteCommitted(uint256 indexed leafIndex, uint256 commitment, bytes ciphertext);

    error Reentrancy();
    error InvalidVerifier();
    error LengthMismatch();
    error InvalidToken(address token);
    error DuplicateToken(address token);
    error ZeroCap();
    error RelayerMustBeZero();
    error Expired(uint256 deadline);
    error CiphertextMismatch(uint256 index);
    error UnknownRoot(uint256 root);
    error NullifierAlreadySpent(uint256 nullifier);
    error AmountOutOfRange();
    error RelayerFeeAboveCap(uint256 cap, uint256 given);
    error RefundAboveCap(uint256 cap, uint256 given);
    error TokenWithZeroAmount();
    error UnknownToken(address token);
    error UnexpectedRecipient();
    error MissingRecipient();
    error RefundWithoutWithdrawal();
    error InvalidMoorFee(uint256 expected, uint256 given);
    error InvalidFeeLaneMoorFee(uint256 expected, uint256 given);
    error NativeValueMismatch(uint256 expected, uint256 sent);
    error InvalidProof();

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    /// @param verifier_ The join-split verifier. Fixed for the life of this pool.
    /// @param nativeDepositCap Largest single native-coin deposit.
    /// @param tokens ERC-20 tokens that get a vault; the native coin always has one.
    /// @param tokenDepositCaps Largest single deposit of each token, in its base units.
    /// @param maxRelayerFee_ Largest relayer fee per transaction, in wei; must be nonzero.
    /// @param maxRefund_ Largest refund per withdrawal, in wei; zero turns refunds off.
    constructor(
        IJoinSplitVerifier verifier_,
        uint256 nativeDepositCap,
        address[] memory tokens,
        uint256[] memory tokenDepositCaps,
        uint256 maxRelayerFee_,
        uint256 maxRefund_
    ) {
        if (address(verifier_).code.length == 0) revert InvalidVerifier();
        if (tokens.length != tokenDepositCaps.length) revert LengthMismatch();
        if (maxRelayerFee_ == 0) revert ZeroCap();
        if (maxRelayerFee_ > MAX_AMOUNT || maxRefund_ > MAX_AMOUNT) revert AmountOutOfRange();
        verifier = verifier_;
        maxRelayerFee = maxRelayerFee_;
        maxRefund = maxRefund_;
        deploymentChainId = block.chainid;
        domain = _domainOf(block.chainid, address(this));
        feeAsset = _assetIdOf(block.chainid, address(0));

        if (nativeDepositCap == 0) revert ZeroCap();
        Vault native = new Vault(address(0), nativeDepositCap);
        nativeVault = native;
        _vaults[address(0)] = native;
        for (uint256 i; i < tokens.length; ++i) {
            address token = tokens[i];
            if (token == address(0) || token.code.length == 0) revert InvalidToken(token);
            if (address(_vaults[token]) != address(0)) revert DuplicateToken(token);
            if (tokenDepositCaps[i] == 0) revert ZeroCap();
            _vaults[token] = new Vault(token, tokenDepositCaps[i]);
            _tokens.push(token);
        }

        _tree.init();
        isKnownRoot[MerkleZeros.EMPTY_ROOT] = true;
    }

    /// @notice Deposit, private send or withdrawal, by one join-split proof. Anyone may submit it; the submitter gets
    ///         `extData.relayerFee`. A deposit pulls `extData.extAmount` from `msg.sender` (who approved the token's
    ///         vault) or takes it as `msg.value` for the native coin.
    /// @param ciphertexts The three output ciphertexts, logged for the recipients; their hashes are in `extData`.
    function transact(Transaction calldata txn, ExtData calldata extData, bytes[3] calldata ciphertexts)
        external
        payable
        nonReentrant
    {
        if (extData.relayer != address(0)) revert RelayerMustBeZero();
        if (extData.relayerFee > maxRelayerFee) revert RelayerFeeAboveCap(maxRelayerFee, extData.relayerFee);
        if (extData.refund > maxRefund) revert RefundAboveCap(maxRefund, extData.refund);
        if (block.timestamp > extData.deadline) revert Expired(extData.deadline);
        for (uint256 i; i < 3; ++i) {
            if (keccak256(ciphertexts[i]) != extData.ciphertextHashes[i]) revert CiphertextMismatch(i);
        }
        if (!isKnownRoot[txn.root]) revert UnknownRoot(txn.root);
        (uint256 publicAmount, uint256 publicAsset, Vault vault) = _publicAmount(extData);
        _checkFeeLaneMoorFee(extData);

        if (!verifier.verifyProof(txn.proof, _publicInputs(txn, extData, publicAmount, publicAsset))) {
            revert InvalidProof();
        }

        for (uint256 i; i < 3; ++i) {
            uint256 nullifier = txn.nullifiers[i];
            if (isSpent[nullifier]) revert NullifierAlreadySpent(nullifier);
            isSpent[nullifier] = true;
            emit NullifierSpent(nullifier);
        }
        uint256[] memory leaves = new uint256[](3);
        for (uint256 i; i < 3; ++i) {
            leaves[i] = txn.commitments[i];
        }
        (uint256 firstIndex, uint256 root) = _tree.insert(leaves);
        isKnownRoot[root] = true;
        for (uint256 i; i < 3; ++i) {
            emit NoteCommitted(firstIndex + i, leaves[i], ciphertexts[i]);
        }

        _settle(extData, vault);
    }

    /// @notice The MOOR fee on an amount entered E: 0.10% of E rounded to the nearest base unit, halves rounded up.
    ///         E includes the fee itself, so a valid fee f satisfies f == moorFee(paid out + f).
    function moorFee(uint256 amountEntered) public pure returns (uint256) {
        return (amountEntered * MOOR_FEE_BPS + BPS / 2) / BPS;
    }

    /// @notice asset_id of `token` on this pool's chain (`assetIdOf` in `packages/circuits/src/note.ts`);
    ///         `address(0)` is the native coin.
    function assetId(address token) external view returns (uint256) {
        return _assetIdOf(deploymentChainId, token);
    }

    /// @notice The vault holding `token` (`address(0)`: the native coin), or `address(0)` if this pool has none.
    function vaultOf(address token) external view returns (Vault) {
        return _vaults[token];
    }

    /// @notice ERC-20 tokens with a vault, in constructor order.
    function tokens() external view returns (address[] memory) {
        return _tokens;
    }

    function currentRoot() external view returns (uint256) {
        return _tree.root;
    }

    /// @notice Leaf index the next output note will get.
    function nextLeafIndex() external view returns (uint256) {
        return _tree.nextIndex;
    }

    /// @dev Applies the rules on ExtData that the circuit cannot see and returns the main lane's public amount
    ///      (field-encoded: x, or r - x for -x), the asset it moves and the vault that moves it.
    function _publicAmount(ExtData calldata extData)
        private
        view
        returns (uint256 publicAmount, uint256 publicAsset, Vault vault)
    {
        int256 extAmount = extData.extAmount;
        if (extAmount > int256(MAX_AMOUNT) || extAmount < -int256(MAX_AMOUNT)) revert AmountOutOfRange();
        if (extData.moorFee > MAX_AMOUNT || extData.feeLaneMoorFee > MAX_AMOUNT) revert AmountOutOfRange();

        if (extAmount == 0) {
            // Private send: no vault named, so a relayed send never shows its asset (ADR-0024 C4).
            if (extData.token != address(0)) revert TokenWithZeroAmount();
            if (extData.recipient != address(0)) revert UnexpectedRecipient();
            if (extData.moorFee != 0) revert InvalidMoorFee(0, extData.moorFee);
            if (extData.refund != 0) revert RefundWithoutWithdrawal();
            if (msg.value != 0) revert NativeValueMismatch(0, msg.value);
            return (0, 0, Vault(address(0)));
        }

        address token = extData.token;
        vault = _vaults[token];
        if (address(vault) == address(0)) revert UnknownToken(token);
        publicAsset = token == address(0) ? feeAsset : _assetIdOf(deploymentChainId, token);

        if (extAmount > 0) {
            if (extData.recipient != address(0)) revert UnexpectedRecipient();
            if (extData.moorFee != 0) revert InvalidMoorFee(0, extData.moorFee);
            if (extData.refund != 0) revert RefundWithoutWithdrawal();
            uint256 expectedValue = token == address(0) ? uint256(extAmount) : 0;
            if (msg.value != expectedValue) revert NativeValueMismatch(expectedValue, msg.value);
            return (uint256(extAmount), publicAsset, vault);
        }

        if (extData.recipient == address(0)) revert MissingRecipient();
        if (msg.value != 0) revert NativeValueMismatch(0, msg.value);
        uint256 amount = uint256(-extAmount);
        // The amount entered E: what leaves the notes of the main lane, plus, when that lane is the native coin, the
        // relayer fee and refund the fee lane pays in the same coin (ADR-0019 R1, ADR-0024 C4).
        uint256 entered = amount + extData.moorFee;
        if (token == address(0)) entered += extData.relayerFee + extData.refund;
        uint256 expectedFee = moorFee(entered);
        if (extData.moorFee != expectedFee) revert InvalidMoorFee(expectedFee, extData.moorFee);
        uint256 magnitude = amount + extData.moorFee;
        if (magnitude > MAX_AMOUNT) revert AmountOutOfRange();
        publicAmount = FIELD_SIZE - magnitude;
    }

    /// @dev The fee lane pays 0.10% on the native coin it sends to 0x addresses (relayer fee and refund), on
    ///      E_fee = relayerFee + refund + feeLaneMoorFee. A native-coin withdrawal already charged those coins in the
    ///      main lane's E, so its fee lane must pay nothing. The circuit makes the fee-lane notes pay the amount.
    function _checkFeeLaneMoorFee(ExtData calldata extData) private pure {
        uint256 expected;
        if (extData.extAmount >= 0 || extData.token != address(0)) {
            expected = moorFee(extData.relayerFee + extData.refund + extData.feeLaneMoorFee);
        }
        if (extData.feeLaneMoorFee != expected) revert InvalidFeeLaneMoorFee(expected, extData.feeLaneMoorFee);
    }

    function _publicInputs(
        Transaction calldata txn,
        ExtData calldata extData,
        uint256 publicAmount,
        uint256 publicAsset
    ) private view returns (uint256[15] memory inputs) {
        inputs[0] = txn.root;
        for (uint256 i; i < 3; ++i) {
            inputs[1 + i] = txn.nullifiers[i];
            inputs[4 + i] = txn.commitments[i];
        }
        inputs[7] = publicAmount;
        inputs[8] = publicAsset;
        inputs[9] = extData.relayerFee;
        inputs[10] = extData.refund;
        inputs[11] = extData.feeLaneMoorFee;
        inputs[12] = feeAsset;
        inputs[13] = uint256(keccak256(abi.encode(extData))) % FIELD_SIZE;
        inputs[14] = domain;
    }

    /// @dev Moves the funds once every check and state change is done. A deposit goes into the main lane's vault; a
    ///      withdrawal pays the recipient from it and accrues its MOOR fee there. The relayer fee, the refund and the
    ///      fee-lane MOOR fee always come from the native-coin vault, which is the only vault a relayed private send
    ///      touches. No fee is sent to the fee recipient here (see `Vault.sweepFees`).
    function _settle(ExtData calldata extData, Vault vault) private {
        int256 extAmount = extData.extAmount;
        if (extAmount > 0) {
            if (extData.token == address(0)) {
                vault.depositNative{value: msg.value}(msg.sender);
            } else {
                vault.depositToken(msg.sender, uint256(extAmount));
            }
        } else if (extAmount < 0) {
            vault.pay(extData.recipient, uint256(-extAmount));
            if (extData.moorFee != 0) vault.accrueFee(extData.moorFee);
        }
        if (extData.relayerFee != 0) nativeVault.pay(msg.sender, extData.relayerFee);
        if (extData.refund != 0) nativeVault.pay(extData.recipient, extData.refund);
        if (extData.feeLaneMoorFee != 0) nativeVault.accrueFee(extData.feeLaneMoorFee);
    }

    /// @dev D = SHA-256("MOOR/v1/domain" || chain_family || chain_id (32 B) || pool_id (32 B)), last 31 bytes
    ///      (hash-and-tree.md 5.3).
    function _domainOf(uint256 chainId, address pool) private pure returns (uint256) {
        return _chainScopedId("MOOR/v1/domain", chainId, bytes32(uint256(uint160(pool))));
    }

    /// @dev asset_id = SHA-256("MOOR/v1/asset" || chain_family || chain_id (32 B) || token (32 B))[1..32].
    function _assetIdOf(uint256 chainId, address token) private pure returns (uint256) {
        return _chainScopedId("MOOR/v1/asset", chainId, bytes32(uint256(uint160(token))));
    }

    function _chainScopedId(string memory label, uint256 chainId, bytes32 item) private pure returns (uint256) {
        return uint256(sha256(abi.encodePacked(label, CHAIN_FAMILY_EVM, chainId, item))) & LOW_248_BITS;
    }
}
