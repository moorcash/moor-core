// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {IJoinSplitVerifier} from "../interfaces/IJoinSplitVerifier.sol";
import {ISanctionsOracle} from "../interfaces/ISanctionsOracle.sol";
import {ISwapRouter02} from "../interfaces/ISwapRouter02.sol";
import {IWETH9} from "../interfaces/IWETH9.sol";
import {IncrementalMerkleTree} from "../libraries/IncrementalMerkleTree.sol";
import {MerkleZeros} from "../libraries/MerkleZeros.sol";
import {Poseidon2T3} from "../libraries/Poseidon2T3.sol";
import {GovernedUpgradeable} from "../governance/GovernedUpgradeable.sol";
import {Vault} from "./Vault.sol";
import {VaultFactory} from "./VaultFactory.sol";

/// @title Pool: the one shielded pool of a chain (deposit, private send, withdrawal, Private Swap)
/// @notice Checks every join-split proof and keeps the shared state: one depth-32 note tree, every root it ever had,
///         and the set of spent nullifiers. It holds no funds. Each asset sits in its own `Vault`, a beacon proxy
///         `VaultFactory` deploys, and only this Pool can tell a vault to take a deposit or pay out. Any ERC-20 gets a
///         vault the first time it is deposited or is a swap's output, by whoever submits that transaction, with no
///         vote and no deposit cap (ADR-0047); the native coin and the tokens listed at initialization get theirs then.
///
///         One circuit for every action (ADR-0022 D7, ADR-0030 P1): 2 main inputs, 4 main outputs and the fee lane's
///         1 input and 1 output, so every transaction inserts five notes. The main lane moves one asset (a swap: one
///         asset in, one out); the native-coin fee lane pays
///         the relayer fee to whoever submits the transaction (binding ANY, ADR-0017) and the refund to the recipient,
///         both from the native-coin vault (ADR-0022 D8).
///
///         The MOOR fee `moorFee` is taken in the main lane's asset on the amount entered E, the fee included,
///         rounded to the nearest base unit with an exact half rounded up: 0.15% on a deposit, where E = extAmount is
///         what the depositor sends and the notes receive E - moorFee; 0.15% on a withdrawal, where
///         E = |extAmount| + moorFee is what leaves the notes. The relayer fee and the refund leave through the fee
///         lane with no MOOR fee (ADR-0033 F1), also when the main lane is the native coin. A send to a MOOR address
///         pays nothing, relayed or not. Fees are not sent out here: each vault keeps them in `accruedFees` until
///         anyone calls its `sweepFees`, so a frozen fee recipient cannot block a withdrawal.
///
///         Private Swap (`swap`, ADR-0030 P5 to P9): one transaction in which the proof spends E of the input asset,
///         the input vault accrues the 0.20% swap fee and sends the rest through the one router fixed at deployment
///         (the `SwapAdapter`, which routes over Uniswap v2, v3 and hook-less v4 pools, ADR-0047),
///         the output vault measures what comes back, the proof's own notes hold `minOut` of the output asset, and the
///         Pool makes one more note for the surplus from the owner-hidden partial commitment the user bound in the
///         swap data. The relayer fee comes from the fee lane, also on a native-coin input.
///
///         Compliance (ADR-0034): every proof carries `assocRoot`, the root of an association set the user proves the
///         labels of their notes against, or 0 for no proof. The Pool does not check it: it passes it to the verifier
///         and logs a non-zero one (`AssociationRoot`), so anyone can see which set a transaction used. No contract
///         refuses a transaction because of a set.
///
///         Deposit screening (ADR-0037): a deposit is refused when the onchain sanctions oracle fixed at deployment
///         answers that its sender is listed. Nothing else reads the oracle, so withdrawals, sends and swaps never
///         depend on it. A zero oracle checks nothing (Robinhood Chain has none); an oracle that reverts, runs out of
///         gas or answers in another shape lets the deposit through.
///
///         Not private by itself: deposits and withdrawals show their asset, amount and address; a relayed send shows
///         its relayer fee; a swap shows both tokens, the path, amountIn, the swap fee, amountOut, minOut and the
///         surplus. A Pool on the UNSAFE test verifier must never hold value.
/// @dev No owner, admin, pause, freeze, seizure or recovery path (master spec Part II section 5, ADR-0002). The Pool
///      runs behind an ERC-1967 proxy that only the MOOR Governance contract can upgrade, after a passed token-holder
///      vote and a 7-day timelock (ADR-0046); a new implementation can change any rule here, the fee rules included.
///      This implementation sets the verifier, the vault factory, the listed tokens' deposit caps, the fee-lane caps,
///      the swap router, the wrapped native coin and the domain once, at initialization, and has no function that
///      changes them; the vault list only grows, one vault per token. The domain is computed from the proxy's address,
///      which an upgrade keeps. The circuit's public inputs (PUBLIC_INPUTS in
///      `packages/circuits/src/joinsplit.ts`) are built here: `publicAmount` from ExtData by the fee rule,
///      `publicAsset` from the vault's token, `publicAmountOut` and `publicAssetOut` (zero outside a swap) from the
///      swap data, `feeAsset` and `domain` from this deployment, `extDataHash` =
///      keccak256(abi.encode(extData)) mod r; `relayerFee` and `refund` are copied from ExtData after the checks
///      below; `assocRoot` from the transaction; `surplusP` from the swap data (zero outside a swap).
contract Pool is GovernedUpgradeable {
    using IncrementalMerkleTree for IncrementalMerkleTree.Tree;

    /// @notice What the Pool is initialized with; every field is set once and kept for the life of this
    ///         implementation.
    struct Config {
        /// The join-split verifier.
        IJoinSplitVerifier verifier;
        /// Largest single native-coin deposit.
        uint256 nativeDepositCap;
        /// ERC-20 tokens that get a vault; the native coin always has one.
        address[] tokens;
        /// Largest single deposit of each token, in its base units.
        uint256[] tokenDepositCaps;
        /// Largest relayer fee per transaction, in wei; must be nonzero.
        uint256 maxRelayerFee;
        /// Largest refund per withdrawal, in wei; zero turns refunds off.
        uint256 maxRefund;
        /// The `SwapAdapter` proxy every vault swaps through (ADR-0030 P8, ADR-0047).
        ISwapRouter02 swapRouter;
        /// The chain's wrapped native coin (WETH9).
        IWETH9 wrappedNative;
        /// The onchain sanctions oracle deposits are checked against; zero for none (ADR-0037).
        ISanctionsOracle sanctionsOracle;
    }

    /// @custom:storage-location erc7201:moor.storage.Pool
    struct PoolStorage {
        IJoinSplitVerifier verifier;
        Vault nativeVault;
        uint256 domain;
        uint256 feeAsset;
        uint256 deploymentChainId;
        uint256 maxRelayerFee;
        uint256 maxRefund;
        ISwapRouter02 swapRouter;
        IWETH9 wrappedNative;
        ISanctionsOracle sanctionsOracle;
        mapping(address token => Vault) vaults;
        address[] tokens;
        mapping(uint256 root => bool) isKnownRoot;
        mapping(uint256 nullifier => bool) isSpent;
        IncrementalMerkleTree.Tree tree;
        VaultFactory vaultFactory;
    }

    /// @notice Data the proof binds through `extDataHash` (ADR-0024 C4). Field order is the order of `ExtData` in
    ///         `packages/circuits/src/ext-data.ts`; every field is static, so abi.encode gives 14 words. The layout,
    ///         `swapDataHash` last, is provisional until the circuit is frozen (ADR-0030 leaves it open).
    struct ExtData {
        /// Withdrawal recipient; zero for a deposit or a private send.
        address recipient;
        /// Always zero: whoever submits the transaction receives the relayer fee (ADR-0017).
        address relayer;
        /// Positive: deposit, the amount the depositor sends, fee included. Negative: amount the recipient receives, or
        /// a swap's amountIn. Zero: private send.
        int256 extAmount;
        /// Native coin, from the fee lane, to `msg.sender`.
        uint256 relayerFee;
        /// Native coin, from the fee lane, to `recipient`; withdrawals only.
        uint256 refund;
        /// MOOR fee in the main lane's asset: the 0.15% deposit fee out of the amount sent, the 0.15% withdrawal fee
        /// from the main lane, the 0.20% swap fee on a swap, zero on a private send.
        uint256 moorFee;
        /// Last block timestamp at which the transaction is accepted.
        uint256 deadline;
        /// Token of the main lane's vault, `address(0)` for the native coin; must be zero for a private send.
        address token;
        /// keccak256 of each output ciphertext: main outputs 0 to 3, then the fee output.
        bytes32[5] ciphertextHashes;
        /// keccak256(abi.encode(SwapData)) on a swap; must be zero for deposit, send and withdrawal.
        bytes32 swapDataHash;
    }

    /// @notice What a swap binds beyond ExtData, through `ExtData.swapDataHash` (`SwapData` in
    ///         `packages/circuits/src/swap-data.ts`). Layout provisional, like ExtData's.
    struct SwapData {
        /// Token of the output vault, `address(0)` for the native coin.
        address tokenOut;
        /// The total of the proof's output-asset notes (`publicAmountOut`) and the router's `amountOutMinimum`.
        uint128 minOut;
        /// Uniswap v3 path from the input token to the output token; the wrapped native coin stands for the native
        /// coin at either end.
        bytes path;
        /// P = H(note-owner; owner, rho, rcm, label) of the user's surplus note, below the field size; the proof binds
        /// it to the transaction's main label (ADR-0034).
        uint256 surplusP;
        /// keccak256 of the surplus note's ciphertext.
        bytes32 surplusCiphertextHash;
    }

    /// @notice One join-split. `proof` is A | B | C in EIP-2537 encoding (512 bytes).
    struct Transaction {
        bytes proof;
        uint256 root;
        uint256[3] nullifiers;
        uint256[5] commitments;
        /// Root of the association set the proof's labels are proven against, or 0 for no proof (ADR-0034).
        uint256 assocRoot;
    }

    /// @notice Order r of the BLS12-381 scalar field.
    uint256 public constant FIELD_SIZE = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;
    /// @notice Note values and public amounts are u128 (ADR-0022 D5).
    uint256 public constant MAX_AMOUNT = type(uint128).max;
    /// @notice The withdrawal fee: 0.15% of the amount entered.
    uint256 public constant MOOR_FEE_BPS = 15;
    /// @notice The deposit fee: 0.15% of the amount sent.
    uint256 public constant DEPOSIT_FEE_BPS = 15;
    /// @notice 0.20% of the amount entered, on a Private Swap's input (ADR-0018 R7, ADR-0030 P6).
    uint256 public constant SWAP_FEE_BPS = 20;
    uint256 private constant BPS = 10_000;
    uint8 private constant CHAIN_FAMILY_EVM = 1;
    uint256 private constant LOW_248_BITS = (1 << 248) - 1;
    uint256 private constant OUTPUTS = 5;
    /// @dev Sponge capacity of the note commitment, tag("MOOR/v1/note-cm") + 4 * 2^248 (4 inputs), as `hash` in
    ///      `packages/circuits/src/hash.ts` sets it.
    uint256 private constant NOTE_CM_CAPACITY = uint256(uint120(bytes15("MOOR/v1/note-cm"))) + (4 << 248);
    /// @dev The shortest `SwapAdapter` path: a 20-byte token, a 3-byte hop field and a 20-byte token.
    uint256 private constant MIN_PATH = 43;
    /// @dev Gas given to the sanctions oracle; the Chainalysis oracle's `isSanctioned` needs a few thousand.
    uint256 private constant ORACLE_GAS = 100_000;
    /// @dev keccak256(abi.encode(uint256(keccak256("moor.storage.Pool")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant POOL_STORAGE = 0x3c953286bcc3d809d4fc802386f0fbe16f3ed20e0f04fc2e95ac8694895a9400;

    /// @dev Transient (EIP-1153): set only for the duration of `transact` or `swap`.
    bool private transient _entered;

    event NullifierSpent(uint256 indexed nullifier);
    /// @notice One per output note of the proof, in output order: main outputs, then the fee output.
    event NoteCommitted(uint256 indexed leafIndex, uint256 commitment, bytes ciphertext);
    /// @notice The surplus note a swap's Pool made on chain, right after the proof's notes. Its owner is inside the
    ///         commitment; its value and asset are public. The wallet that bound `surplusP` finds it here.
    event SurplusNoteCommitted(
        uint256 indexed leafIndex, uint256 commitment, uint256 value, uint256 assetId, bytes ciphertext
    );
    /// @notice The association set a transaction proved its labels against, when it used one (ADR-0034). Logged
    ///         before the transaction's notes.
    event AssociationRoot(uint256 indexed root);
    /// @notice One per swap. `swapFee` is in `tokenIn`; `amountOut - minOut` is the surplus.
    event SwapExecuted(
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 minOut,
        uint256 swapFee
    );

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
    error AssocRootOutOfField();
    error NativeValueMismatch(uint256 expected, uint256 sent);
    error InvalidProof();
    error InvalidSwapRouter();
    error InvalidWrappedNative();
    error InvalidSanctionsOracle();
    error SanctionedDepositor(address depositor);
    error UnexpectedSwapData();
    error SwapAmountNotNegative();
    error SwapRefundNotAllowed();
    error SwapDataMismatch();
    error SameToken();
    error ZeroMinOut();
    error InvalidPath();
    error PathStartMismatch(address expected, address given);
    error PathEndMismatch(address expected, address given);
    error SurplusPOutOfField();
    error InvalidSwapFee(uint256 expected, uint256 given);
    error SurplusOutOfRange(uint256 surplus);

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    /// @notice Sets the Pool up behind its proxy and has `factory` deploy a vault for the native coin and each listed
    ///         token. Runs once, from the proxy's constructor. The Pool is upgradeable only by `governance_`; the
    ///         vaults, by the owner of the factory's beacon.
    function initialize(Config calldata config, VaultFactory factory, address governance_) external initializer {
        __Governed_init(governance_);
        if (address(config.verifier).code.length == 0) revert InvalidVerifier();
        if (address(config.swapRouter).code.length == 0) revert InvalidSwapRouter();
        if (address(config.wrappedNative).code.length == 0) revert InvalidWrappedNative();
        ISanctionsOracle oracle = config.sanctionsOracle;
        if (address(oracle) != address(0) && address(oracle).code.length == 0) revert InvalidSanctionsOracle();
        if (config.tokens.length != config.tokenDepositCaps.length) revert LengthMismatch();
        if (config.maxRelayerFee == 0) revert ZeroCap();
        if (config.maxRelayerFee > MAX_AMOUNT || config.maxRefund > MAX_AMOUNT) revert AmountOutOfRange();
        if (config.nativeDepositCap == 0) revert ZeroCap();

        PoolStorage storage $ = _poolStorage();
        $.verifier = config.verifier;
        $.swapRouter = config.swapRouter;
        $.wrappedNative = config.wrappedNative;
        $.sanctionsOracle = oracle;
        $.maxRelayerFee = config.maxRelayerFee;
        $.maxRefund = config.maxRefund;
        $.deploymentChainId = block.chainid;
        $.domain = _domainOf(block.chainid, address(this));
        $.feeAsset = _assetIdOf(block.chainid, address(0));
        $.vaultFactory = factory;

        _deployVaults($, config);
        $.tree.init();
        $.isKnownRoot[MerkleZeros.EMPTY_ROOT] = true;
    }

    /// @notice Deposit, private send or withdrawal, by one join-split proof. Anyone may submit it; the submitter gets
    ///         `extData.relayerFee`. A deposit pulls `extData.extAmount` from `msg.sender` (who approved the token's
    ///         vault) or takes it as `msg.value` for the native coin; its notes receive that amount less the deposit
    ///         fee `extData.moorFee`.
    /// @param ciphertexts The five output ciphertexts, logged for the recipients; their hashes are in `extData`.
    function transact(Transaction calldata txn, ExtData calldata extData, bytes[5] calldata ciphertexts)
        external
        payable
        nonReentrant
    {
        // A swap's proof binds a non-zero swapDataHash and only `swap` may accept it (ADR-0030 P5).
        if (extData.swapDataHash != 0) revert UnexpectedSwapData();
        if (extData.extAmount > 0) _checkDepositor(msg.sender);
        _checkEnvelope(txn, extData, ciphertexts);
        (uint256 publicAmount, uint256 publicAsset, Vault vault) = _publicAmount(extData);
        _verify(txn, extData, [publicAmount, publicAsset, 0, 0], 0);
        _spend(txn);
        _insertProofNotes(txn, ciphertexts, 0);
        _settle(extData, vault);
    }

    /// @notice Private Swap of one vault's asset into another's, by one join-split proof, in one transaction
    ///         (ADR-0030 P5). Anyone may submit it; the submitter gets `extData.relayerFee`. ExtData carries the input
    ///         side: `token` is the input token, `extAmount = -amountIn`, `moorFee` the 0.20% swap fee f with
    ///         E = amountIn + f, `recipient` and `refund` zero. The proof's output-asset notes sum to
    ///         `swapData.minOut`; whatever the router pays above it becomes the surplus note, made here from
    ///         `swapData.surplusP`. Reverts as a whole, with no nullifier spent, if the router pays less than
    ///         `minOut`, the deadline has passed or any check fails.
    /// @param ciphertexts The five ciphertexts of the proof's outputs; their hashes are in `extData`.
    /// @param surplusCiphertext The surplus note's ciphertext; its hash is in `swapData`. Logged only when there is a
    ///        surplus.
    function swap(
        Transaction calldata txn,
        ExtData calldata extData,
        SwapData calldata swapData,
        bytes[5] calldata ciphertexts,
        bytes calldata surplusCiphertext
    ) external nonReentrant {
        _checkEnvelope(txn, extData, ciphertexts);
        (Vault vaultIn, Vault vaultOut, uint256 publicAmount) = _swapAmounts(extData, swapData);
        if (keccak256(surplusCiphertext) != swapData.surplusCiphertextHash) revert CiphertextMismatch(OUTPUTS);
        uint256 assetOut = _assetOf(swapData.tokenOut);
        _verify(txn, extData, [publicAmount, _assetOf(extData.token), swapData.minOut, assetOut], swapData.surplusP);
        _spend(txn);
        uint256 surplus = _executeSwap(extData, swapData, vaultIn, vaultOut);
        _commitSwapNotes(txn, ciphertexts, surplus, assetOut, swapData.surplusP, surplusCiphertext);
        _payFeeLane(extData);
    }

    /// @dev Accrues the swap fee in the input vault, has it send amountIn through the router to the output vault, and
    ///      has the output vault credit what it measured. Returns the surplus over minOut.
    function _executeSwap(ExtData calldata extData, SwapData calldata swapData, Vault vaultIn, Vault vaultOut)
        private
        returns (uint256 surplus)
    {
        uint256 amountIn = uint256(-extData.extAmount);
        if (extData.moorFee != 0) vaultIn.accrueFee(extData.moorFee);
        vaultOut.prepareSwapCredit();
        vaultIn.swapOut(amountIn, swapData.path, swapData.minOut, address(vaultOut));
        uint256 amountOut = vaultOut.creditSwap(swapData.minOut);
        surplus = amountOut - swapData.minOut;
        // Provisional, not ruled in ADR-0030: a surplus note is a note, so its value must fit the circuit's u128 for
        // it to be spendable. A larger surplus reverts the swap rather than make an unspendable note.
        if (surplus > MAX_AMOUNT) revert SurplusOutOfRange(surplus);
        emit SwapExecuted(extData.token, swapData.tokenOut, amountIn, amountOut, swapData.minOut, extData.moorFee);
    }

    /// @dev Inserts the proof's five notes and, when there is a surplus, the surplus note built here from surplusP,
    ///      in one batch.
    function _commitSwapNotes(
        Transaction calldata txn,
        bytes[5] calldata ciphertexts,
        uint256 surplus,
        uint256 assetOut,
        uint256 surplusP,
        bytes calldata surplusCiphertext
    ) private {
        uint256 surplusCommitment = surplus == 0 ? 0 : _noteCommitment(surplus, assetOut, surplusP);
        uint256 firstIndex = _insertProofNotes(txn, ciphertexts, surplusCommitment);
        if (surplus != 0) {
            emit SurplusNoteCommitted(firstIndex + OUTPUTS, surplusCommitment, surplus, assetOut, surplusCiphertext);
        }
    }

    /// @notice The withdrawal fee on an amount entered E: 0.15% of E rounded to the nearest base unit, halves rounded
    ///         up. E includes the fee itself, so a valid fee f satisfies f == moorFee(paid out + f).
    function moorFee(uint256 amountEntered) public pure returns (uint256) {
        return (amountEntered * MOOR_FEE_BPS + BPS / 2) / BPS;
    }

    /// @notice The deposit fee on an amount entered E, what the depositor sends: 0.15% of E rounded to the nearest
    ///         base unit, halves rounded up. The deposit's notes receive E - depositFee(E).
    function depositFee(uint256 amountEntered) public pure returns (uint256) {
        return (amountEntered * DEPOSIT_FEE_BPS + BPS / 2) / BPS;
    }

    /// @notice The 0.20% swap fee on an amount entered E, rounded to the nearest base unit, halves rounded up. E includes
    ///         the fee, so a valid fee f satisfies f == swapFee(amountIn + f).
    function swapFee(uint256 amountEntered) public pure returns (uint256) {
        return (amountEntered * SWAP_FEE_BPS + BPS / 2) / BPS;
    }

    /// @notice asset_id of `token` on this pool's chain (`assetIdOf` in `packages/circuits/src/note.ts`);
    ///         `address(0)` is the native coin.
    function assetId(address token) external view returns (uint256) {
        return _assetIdOf(_poolStorage().deploymentChainId, token);
    }

    /// @notice The vault holding `token` (`address(0)`: the native coin), or `address(0)` if this pool has none.
    function vaultOf(address token) external view returns (Vault) {
        return _poolStorage().vaults[token];
    }

    /// @notice ERC-20 tokens with a vault, in creation order. Anyone can grow it by depositing a new token, so a
    ///         reader that must not fail should use the factory's `VaultCreated` logs instead.
    function tokens() external view returns (address[] memory) {
        return _poolStorage().tokens;
    }

    function currentRoot() external view returns (uint256) {
        return _poolStorage().tree.root;
    }

    /// @notice Leaf index the next output note will get.
    function nextLeafIndex() external view returns (uint256) {
        return _poolStorage().tree.nextIndex;
    }

    function isKnownRoot(uint256 root) external view returns (bool) {
        return _poolStorage().isKnownRoot[root];
    }

    function isSpent(uint256 nullifier) external view returns (bool) {
        return _poolStorage().isSpent[nullifier];
    }

    function verifier() external view returns (IJoinSplitVerifier) {
        return _poolStorage().verifier;
    }

    /// @notice The factory that deploys this Pool's vaults (ADR-0047).
    function vaultFactory() external view returns (VaultFactory) {
        return _poolStorage().vaultFactory;
    }

    function nativeVault() external view returns (Vault) {
        return _poolStorage().nativeVault;
    }

    /// @notice Domain value D of this pool (`domainValue` in `packages/circuits/src/note.ts`): chain family EVM, the
    ///         deployment chain id and pool id = the proxy's address left-padded to 32 bytes.
    function domain() external view returns (uint256) {
        return _poolStorage().domain;
    }

    /// @notice asset_id of the native coin (token address zero) on this chain, the fee lane's asset.
    function feeAsset() external view returns (uint256) {
        return _poolStorage().feeAsset;
    }

    /// @notice Chain id the domain and asset ids were computed for.
    function deploymentChainId() external view returns (uint256) {
        return _poolStorage().deploymentChainId;
    }

    /// @notice Largest relayer fee one transaction may pay, in wei.
    /// @dev A sanity bound: the relayer fee pays no MOOR fee (ADR-0033 F1) and is meant to cover gas, and under binding
    ///      ANY the submitter can be the user's own fresh address.
    function maxRelayerFee() external view returns (uint256) {
        return _poolStorage().maxRelayerFee;
    }

    /// @notice Largest refund one withdrawal may pay, in wei (gas money for a fresh recipient address). Zero turns
    ///         refunds off, as an explicit deployment choice.
    function maxRefund() external view returns (uint256) {
        return _poolStorage().maxRefund;
    }

    /// @notice The chain's Uniswap SwapRouter02 (ADR-0030 P8).
    function swapRouter() external view returns (ISwapRouter02) {
        return _poolStorage().swapRouter;
    }

    /// @notice The chain's wrapped native coin (WETH9, ADR-0030 P9).
    function wrappedNative() external view returns (IWETH9) {
        return _poolStorage().wrappedNative;
    }

    /// @notice The onchain sanctions oracle deposits are checked against; zero for none.
    function sanctionsOracle() external view returns (ISanctionsOracle) {
        return _poolStorage().sanctionsOracle;
    }

    /// @dev Refuses a deposit whose sender the sanctions oracle lists (ADR-0037). Fails open: with no oracle, or when the
    ///      call reverts, runs out of its gas or returns anything but one ABI word, the deposit goes ahead, so a broken
    ///      or hostile oracle can never stop deposits, let alone anything else.
    function _checkDepositor(address depositor) private view {
        ISanctionsOracle oracle = _poolStorage().sanctionsOracle;
        if (address(oracle) == address(0)) return;
        (bool ok, bytes memory answer) =
            address(oracle).staticcall{gas: ORACLE_GAS}(abi.encodeCall(ISanctionsOracle.isSanctioned, (depositor)));
        if (ok && answer.length == 32 && abi.decode(answer, (uint256)) == 1) revert SanctionedDepositor(depositor);
    }

    /// @dev Checks shared by `transact` and `swap` that do not depend on the amount rules.
    function _checkEnvelope(Transaction calldata txn, ExtData calldata extData, bytes[5] calldata ciphertexts)
        private
        view
    {
        PoolStorage storage $ = _poolStorage();
        if (extData.relayer != address(0)) revert RelayerMustBeZero();
        uint256 relayerFeeCap = $.maxRelayerFee;
        if (extData.relayerFee > relayerFeeCap) revert RelayerFeeAboveCap(relayerFeeCap, extData.relayerFee);
        uint256 refundCap = $.maxRefund;
        if (extData.refund > refundCap) revert RefundAboveCap(refundCap, extData.refund);
        if (block.timestamp > extData.deadline) revert Expired(extData.deadline);
        for (uint256 i; i < OUTPUTS; ++i) {
            if (keccak256(ciphertexts[i]) != extData.ciphertextHashes[i]) revert CiphertextMismatch(i);
        }
        if (!$.isKnownRoot[txn.root]) revert UnknownRoot(txn.root);
    }

    /// @dev The swap's rules on ExtData and SwapData (ADR-0030 P5, P6): a negative extAmount, no recipient, refund or
    ///      native value, the swap data hash, two different tokens (the output's vault is created if it has none), a
    ///      path between them, a non-zero
    ///      minOut, a surplusP in the field and the exact swap fee. Returns both vaults and the field-encoded
    ///      publicAmount, r - E.
    function _swapAmounts(ExtData calldata extData, SwapData calldata swapData)
        private
        returns (Vault vaultIn, Vault vaultOut, uint256 publicAmount)
    {
        int256 extAmount = extData.extAmount;
        if (extAmount >= 0) revert SwapAmountNotNegative();
        if (extAmount < -int256(MAX_AMOUNT)) revert AmountOutOfRange();
        if (extData.moorFee > MAX_AMOUNT) revert AmountOutOfRange();
        if (extData.recipient != address(0)) revert UnexpectedRecipient();
        if (extData.refund != 0) revert SwapRefundNotAllowed();
        if (extData.swapDataHash != keccak256(abi.encode(swapData))) revert SwapDataMismatch();

        address tokenIn = extData.token;
        address tokenOut = swapData.tokenOut;
        vaultIn = _vault(tokenIn, false);
        vaultOut = _vault(tokenOut, true);
        address routerIn = _routerToken(tokenIn);
        address routerOut = _routerToken(tokenOut);
        // Provisional, not ruled in ADR-0030: also refuses the native coin against a vault of the wrapped native
        // coin, since the router would see one token.
        if (routerIn == routerOut) revert SameToken();
        _checkPath(swapData.path, routerIn, routerOut);
        if (swapData.minOut == 0) revert ZeroMinOut();
        if (swapData.surplusP >= FIELD_SIZE) revert SurplusPOutOfField();

        uint256 entered = uint256(-extAmount) + extData.moorFee;
        uint256 expectedFee = swapFee(entered);
        if (extData.moorFee != expectedFee) revert InvalidSwapFee(expectedFee, extData.moorFee);
        if (entered > MAX_AMOUNT) revert AmountOutOfRange();
        publicAmount = FIELD_SIZE - entered;
    }

    /// @dev A path of at least one hop from `tokenIn` to `tokenOut`. Its hops, intermediate tokens and pools are the
    ///      user's choice, bound by the proof through the swap data hash; the `SwapAdapter` parses them and reverts
    ///      on anything malformed.
    function _checkPath(bytes calldata path, address tokenIn, address tokenOut) private pure {
        uint256 length = path.length;
        if (length < MIN_PATH) revert InvalidPath();
        address first = address(bytes20(path[:20]));
        if (first != tokenIn) revert PathStartMismatch(tokenIn, first);
        address last = address(bytes20(path[length - 20:]));
        if (last != tokenOut) revert PathEndMismatch(tokenOut, last);
    }

    function _routerToken(address token) private view returns (address) {
        return token == address(0) ? address(_poolStorage().wrappedNative) : token;
    }

    function _assetOf(address token) private view returns (uint256) {
        PoolStorage storage $ = _poolStorage();
        return token == address(0) ? $.feeAsset : _assetIdOf($.deploymentChainId, token);
    }

    /// @dev Applies the rules on ExtData that the circuit cannot see and returns the main lane's public amount
    ///      (field-encoded: x, or r - x for -x), the asset it moves and the vault that moves it.
    function _publicAmount(ExtData calldata extData)
        private
        returns (uint256 publicAmount, uint256 publicAsset, Vault vault)
    {
        int256 extAmount = extData.extAmount;
        if (extAmount > int256(MAX_AMOUNT) || extAmount < -int256(MAX_AMOUNT)) revert AmountOutOfRange();
        if (extData.moorFee > MAX_AMOUNT) revert AmountOutOfRange();

        if (extAmount == 0) {
            // Private send: no vault named, so a relayed send never shows its asset (ADR-0024 C4).
            if (extData.token != address(0)) revert TokenWithZeroAmount();
            if (extData.recipient != address(0)) revert UnexpectedRecipient();
            if (extData.moorFee != 0) revert InvalidMoorFee(0, extData.moorFee);
            if (extData.refund != 0) revert RefundWithoutWithdrawal();
            if (msg.value != 0) revert NativeValueMismatch(0, msg.value);
            return (0, 0, Vault(payable(address(0))));
        }

        address token = extData.token;
        vault = _vault(token, extAmount > 0);
        publicAsset = _assetOf(token);

        if (extAmount > 0) {
            if (extData.recipient != address(0)) revert UnexpectedRecipient();
            if (extData.refund != 0) revert RefundWithoutWithdrawal();
            // The depositor sends E = extAmount; the fee comes out of it and the notes receive the rest.
            uint256 sent = uint256(extAmount);
            uint256 expectedDepositFee = depositFee(sent);
            if (extData.moorFee != expectedDepositFee) revert InvalidMoorFee(expectedDepositFee, extData.moorFee);
            uint256 expectedValue = token == address(0) ? sent : 0;
            if (msg.value != expectedValue) revert NativeValueMismatch(expectedValue, msg.value);
            return (sent - expectedDepositFee, publicAsset, vault);
        }

        if (extData.recipient == address(0)) revert MissingRecipient();
        if (msg.value != 0) revert NativeValueMismatch(0, msg.value);
        uint256 amount = uint256(-extAmount);
        // The amount entered E: what leaves the notes of the main lane (ADR-0019 R1). The relayer fee and refund leave
        // through the fee lane and are not in E, also when the main lane is the native coin (ADR-0033).
        uint256 entered = amount + extData.moorFee;
        uint256 expectedFee = moorFee(entered);
        if (extData.moorFee != expectedFee) revert InvalidMoorFee(expectedFee, extData.moorFee);
        uint256 magnitude = amount + extData.moorFee;
        if (magnitude > MAX_AMOUNT) revert AmountOutOfRange();
        publicAmount = FIELD_SIZE - magnitude;
    }

    /// @dev Builds the 20 public inputs in circuit order (`IJoinSplitVerifier`; order frozen by ADR-0038) and
    ///      verifies the proof. `amounts` is publicAmount, publicAsset, publicAmountOut, publicAssetOut; the last two
    ///      are zero outside a swap, and so is `surplusP`, which the circuit binds only when publicAmountOut is not
    ///      zero.
    function _verify(Transaction calldata txn, ExtData calldata extData, uint256[4] memory amounts, uint256 surplusP)
        private
    {
        if (txn.assocRoot >= FIELD_SIZE) revert AssocRootOutOfField();
        IJoinSplitVerifier proofVerifier = _poolStorage().verifier;
        if (!proofVerifier.verifyProof(txn.proof, _publicInputs(txn, extData, amounts, surplusP))) {
            revert InvalidProof();
        }
        if (txn.assocRoot != 0) emit AssociationRoot(txn.assocRoot);
    }

    function _publicInputs(
        Transaction calldata txn,
        ExtData calldata extData,
        uint256[4] memory amounts,
        uint256 surplusP
    ) private view returns (uint256[20] memory inputs) {
        inputs[0] = txn.root;
        for (uint256 i; i < 3; ++i) {
            inputs[1 + i] = txn.nullifiers[i];
        }
        for (uint256 i; i < OUTPUTS; ++i) {
            inputs[4 + i] = txn.commitments[i];
        }
        for (uint256 i; i < 4; ++i) {
            inputs[9 + i] = amounts[i];
        }
        inputs[13] = extData.relayerFee;
        inputs[14] = extData.refund;
        PoolStorage storage $ = _poolStorage();
        inputs[15] = $.feeAsset;
        inputs[16] = uint256(keccak256(abi.encode(extData))) % FIELD_SIZE;
        inputs[17] = $.domain;
        inputs[18] = txn.assocRoot;
        inputs[19] = surplusP;
    }

    function _spend(Transaction calldata txn) private {
        mapping(uint256 => bool) storage spent = _poolStorage().isSpent;
        for (uint256 i; i < 3; ++i) {
            uint256 nullifier = txn.nullifiers[i];
            if (spent[nullifier]) revert NullifierAlreadySpent(nullifier);
            spent[nullifier] = true;
            emit NullifierSpent(nullifier);
        }
    }

    /// @dev Inserts the proof's five notes, and `extraLeaf` after them when it is non-zero (a swap's surplus note), as
    ///      one batch.
    /// @return firstIndex The leaf index of the proof's first output.
    function _insertProofNotes(Transaction calldata txn, bytes[5] calldata ciphertexts, uint256 extraLeaf)
        private
        returns (uint256 firstIndex)
    {
        uint256[] memory leaves = new uint256[](extraLeaf == 0 ? OUTPUTS : OUTPUTS + 1);
        for (uint256 i; i < OUTPUTS; ++i) {
            leaves[i] = txn.commitments[i];
        }
        if (extraLeaf != 0) leaves[OUTPUTS] = extraLeaf;
        PoolStorage storage $ = _poolStorage();
        uint256 root;
        (firstIndex, root) = $.tree.insert(leaves);
        $.isKnownRoot[root] = true;
        for (uint256 i; i < OUTPUTS; ++i) {
            emit NoteCommitted(firstIndex + i, leaves[i], ciphertexts[i]);
        }
    }

    /// @dev cm = H(MOOR/v1/note-cm; D, value, asset_id, P), the 4-input sponge of `packages/circuits/src/hash.ts`
    ///      over Poseidon2: two permutations, rate 2, output cell 1 (ADR-0030 P2). The owner stays inside P.
    function _noteCommitment(uint256 value, uint256 asset, uint256 ownerCommitment) private view returns (uint256) {
        (uint256 s0, uint256 s1, uint256 s2) = Poseidon2T3.permute(NOTE_CM_CAPACITY, _poolStorage().domain, value);
        (, s1,) = Poseidon2T3.permute(s0, addmod(s1, asset, FIELD_SIZE), addmod(s2, ownerCommitment, FIELD_SIZE));
        return s1;
    }

    /// @dev Moves the funds once every check and state change is done. A deposit goes into the main lane's vault in
    ///      full and accrues its deposit fee there; a withdrawal pays the recipient from it and accrues its MOOR fee
    ///      there. The relayer fee and the refund always come from the native-coin vault, which is the only vault a
    ///      relayed private send touches. No fee is sent to the fee recipient here (see `Vault.sweepFees`).
    function _settle(ExtData calldata extData, Vault vault) private {
        int256 extAmount = extData.extAmount;
        if (extAmount > 0) {
            if (extData.token == address(0)) {
                vault.depositNative{value: msg.value}(msg.sender);
            } else {
                vault.depositToken(msg.sender, uint256(extAmount));
            }
            if (extData.moorFee != 0) vault.accrueFee(extData.moorFee);
        } else if (extAmount < 0) {
            vault.pay(extData.recipient, uint256(-extAmount));
            if (extData.moorFee != 0) vault.accrueFee(extData.moorFee);
        }
        _payFeeLane(extData);
    }

    /// @dev The fee lane's payouts, both from the native-coin vault: the relayer fee to the submitter and the refund to
    ///      the recipient (never on a swap).
    function _payFeeLane(ExtData calldata extData) private {
        if (extData.relayerFee == 0 && extData.refund == 0) return;
        Vault native = _poolStorage().nativeVault;
        if (extData.relayerFee != 0) native.pay(msg.sender, extData.relayerFee);
        if (extData.refund != 0) native.pay(extData.recipient, extData.refund);
    }

    /// @dev The native coin's vault first, then one per listed token with its cap.
    function _deployVaults(PoolStorage storage $, Config calldata config) private {
        $.nativeVault = _createVault($, address(0), config.nativeDepositCap);
        for (uint256 i; i < config.tokens.length; ++i) {
            address token = config.tokens[i];
            if (token == address(0)) revert InvalidToken(token);
            if (address($.vaults[token]) != address(0)) revert DuplicateToken(token);
            uint256 cap = config.tokenDepositCaps[i];
            if (cap == 0) revert ZeroCap();
            _createVault($, token, cap);
        }
    }

    /// @dev The vault of `token`. One it has none gets created when `create` is set (a deposit, a swap's output),
    ///      with no deposit cap beyond the u128 amount limit; otherwise the token is refused, since no note of it can
    ///      exist.
    function _vault(address token, bool create) private returns (Vault vault) {
        PoolStorage storage $ = _poolStorage();
        vault = $.vaults[token];
        if (address(vault) != address(0)) return vault;
        if (!create) revert UnknownToken(token);
        vault = _createVault($, token, MAX_AMOUNT);
    }

    function _createVault(PoolStorage storage $, address token, uint256 depositCap) private returns (Vault vault) {
        vault = $.vaultFactory.createVault(token, depositCap, $.swapRouter, $.wrappedNative);
        $.vaults[token] = vault;
        if (token != address(0)) $.tokens.push(token);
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

    function _poolStorage() private pure returns (PoolStorage storage $) {
        assembly ("memory-safe") {
            $.slot := POOL_STORAGE
        }
    }
}
