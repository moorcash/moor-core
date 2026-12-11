pragma circom 2.2.3;

// The join-split with two lanes (ADR-0023 R1), as changed before the phase-2 ceremony by ADR-0030 P1 to P3 (design in
// p2-private-swap-proposal.md 5.1):
//   main lane: inputs 0, 1 in the input asset and outputs 0 to 3, each in the input asset or, by a private selector
//              bit, in the output asset; a public amount in the input asset and a public amount in the output asset;
//   fee lane:  input 2 and output 4, the native coin (public fee_asset), paying the relayer fee, the refund and the
//              MOOR fee on them.
// Deposit, send and withdrawal set publicAmountOut = 0, so every output-asset note has value 0; a Private Swap sets it
// to the swap's minimum output. Every transaction has this shape; unused slots carry zero-value dummy notes.
//
// Every note is committed in two steps (ADR-0030 P2): P = H(note-owner; owner, rho, rcm), then
// cm = H(note-cm; D, value, asset_id, P), so a contract that knows only P can finish a note whose value it learns
// after the proof without learning its owner.

include "bits.circom";
include "jubjub.circom";
include "merkle.circom";
include "poseidon2.circom";

// ASCII labels read as big-endian integers; must match the tags in src/note.ts (the circuit-vs-TypeScript tests
// compare every commitment and nullifier, so a mismatch fails them).
function noteCommitmentTag() {
    return 0x4d4f4f522f76312f6e6f74652d636d; // "MOOR/v1/note-cm"
}

// Provisional label: ADR-0030 names the tag "note-owner"; the "MOOR/v1/" prefix follows the hash-and-tree.md 5.2
// registry, which does not list this tag yet.
function noteOwnerTag() {
    return 0x4d4f4f522f76312f6e6f74652d6f776e6572; // "MOOR/v1/note-owner"
}

function nullifierTag() {
    return 0x4d4f4f522f76312f6e66; // "MOOR/v1/nf"
}

function ownerKeyTag() {
    return 0x4d4f4f522f76312f6f776e6572; // "MOOR/v1/owner"
}

function diversifiedOwnerTag() {
    return 0x4d4f4f522f76312f6f776e65722d64; // "MOOR/v1/owner-d"
}

function rhoTag() {
    return 0x4d4f4f522f76312f72686f; // "MOOR/v1/rho"
}

// cm = H(note-cm; D, value, asset_id, P) with P = H(note-owner; owner, rho, rcm).
template NoteCommitment() {
    signal input domain;
    signal input value;
    signal input assetId;
    signal input owner;
    signal input rho;
    signal input rcm;
    signal output out;

    component p = Poseidon2Sponge(3, noteOwnerTag());
    p.in[0] <== owner;
    p.in[1] <== rho;
    p.in[2] <== rcm;

    component h = Poseidon2Sponge(4, noteCommitmentTag());
    h.in[0] <== domain;
    h.in[1] <== value;
    h.in[2] <== assetId;
    h.in[3] <== p.out;
    out <== h.out;
}

// One spent note: range, ownership through owner_d = H(ok, d), commitment, membership (skipped only at value 0),
// and the nullifier at the position the path bits encode (plus 2^DEPTH for a zero-value dummy).
template SpendNote(DEPTH) {
    signal input domain;
    signal input root;
    signal input ownerKey;
    signal input nk;
    signal input assetId;
    signal input value;
    signal input rho;
    signal input rcm;
    signal input diversifier;
    signal input pathElements[DEPTH];
    signal input pathIndices[DEPTH];
    signal output nullifier;

    component valueBits = Num2Bits(128);
    valueBits.in <== value;

    component owner = Poseidon2Sponge(2, diversifiedOwnerTag());
    owner.in[0] <== ownerKey;
    owner.in[1] <== diversifier;

    component cm = NoteCommitment();
    cm.domain <== domain;
    cm.value <== value;
    cm.assetId <== assetId;
    cm.owner <== owner.out;
    cm.rho <== rho;
    cm.rcm <== rcm;

    component path = MerkleRoot(DEPTH);
    path.leaf <== cm.out;
    path.pathElements <== pathElements;
    path.pathIndices <== pathIndices;

    // A zero-value input may be a dummy that is not in the tree; any other value must be a member.
    value * (root - path.root) === 0;

    // isDummy = (value == 0), forced by the two constraints: value != 0 gives isDummy = 0, value = 0 gives 1.
    // A dummy's nullifier is taken at position + 2^DEPTH, which no leaf has. Without this, a zero-value dummy
    // that copies a real note's rho and position under the owner's nk (known to any full viewing key holder or
    // delegated prover) would publish that note's nullifier and burn it without ask.
    signal valueInverse <-- value != 0 ? 1 / value : 0;
    signal isDummy <== 1 - value * valueInverse;
    value * isDummy === 0;

    // Position binding (hash-and-tree.md 5.4): the nullifier's position is the number the boolean path bits
    // encode, so one note cannot be opened at its leaf while its nullifier names another position. The 32 bits
    // are also the range check position < 2^32, which keeps real positions apart from the dummy offset 2^DEPTH.
    var position = 0;
    for (var h = 0; h < DEPTH; h++) {
        position += pathIndices[h] * (1 << h);
    }

    component nf = Poseidon2Sponge(4, nullifierTag());
    nf.in[0] <== domain;
    nf.in[1] <== nk;
    nf.in[2] <== rho;
    nf.in[3] <== position + isDummy * (1 << DEPTH);
    nullifier <== nf.out;
}

// One created note: range and commitment. rho is computed by the caller from the nullifiers.
template NewNote() {
    signal input domain;
    signal input assetId;
    signal input value;
    signal input owner;
    signal input rho;
    signal input rcm;
    signal output commitment;

    component valueBits = Num2Bits(128);
    valueBits.in <== value;

    component cm = NoteCommitment();
    cm.domain <== domain;
    cm.value <== value;
    cm.assetId <== assetId;
    cm.owner <== owner;
    cm.rho <== rho;
    cm.rcm <== rcm;
    commitment <== cm.out;
}

template JoinSplit(DEPTH) {
    // Public inputs, in this order (circom orders public inputs by declaration). The order is provisional: ADR-0030
    // leaves it to be recorded when the circuit is frozen.
    signal input root;
    signal input nullifier[3];
    signal input commitment[5];
    signal input publicAmount;
    signal input publicAsset;
    signal input publicAmountOut;
    signal input publicAssetOut;
    signal input relayerFee;
    signal input refund;
    signal input feeLaneMoorFee;
    signal input feeAsset;
    signal input extDataHash;
    signal input domain;

    // Private inputs. One spending key per transaction: every input, dummies included, belongs to it.
    signal input ask;
    signal input nk;
    signal input assetId;
    signal input assetOut;
    signal input publicAmountNegative;
    signal input inValue[3];
    signal input inRho[3];
    signal input inRcm[3];
    signal input inDiversifier[3];
    signal input inPathElements[3][DEPTH];
    signal input inPathIndices[3][DEPTH];
    signal input outValue[5];
    signal input outOwner[5];
    signal input outRcm[5];
    // 1 when main output j is in the output asset, 0 when it is in the input asset.
    signal input outSelector[4];

    var FEE_IN = 2;
    var FEE_OUT = 4;
    var MAIN_OUT = 4;

    // Ownership (option c'): A = [ask]B in the circuit, ok = H(owner; A.u, A.v, nk).
    component spendKey = SpendAuthKey();
    spendKey.ask <== ask;
    component ownerKey = Poseidon2Sponge(3, ownerKeyTag());
    ownerKey.in[0] <== spendKey.out[0];
    ownerKey.in[1] <== spendKey.out[1];
    ownerKey.in[2] <== nk;

    component spend[3];
    for (var i = 0; i < 3; i++) {
        spend[i] = SpendNote(DEPTH);
        spend[i].domain <== domain;
        spend[i].root <== root;
        spend[i].ownerKey <== ownerKey.out;
        spend[i].nk <== nk;
        if (i == FEE_IN) {
            spend[i].assetId <== feeAsset;
        } else {
            spend[i].assetId <== assetId;
        }
        spend[i].value <== inValue[i];
        spend[i].rho <== inRho[i];
        spend[i].rcm <== inRcm[i];
        spend[i].diversifier <== inDiversifier[i];
        spend[i].pathElements <== inPathElements[i];
        spend[i].pathIndices <== inPathIndices[i];
        nullifier[i] === spend[i].nullifier;
    }

    // The three nullifiers are pairwise distinct, so no note is spent twice in one proof (the contract also
    // rejects repeats, spec 7).
    signal nullifierDiffInverse[3];
    var pairs[3][2] = [[0, 1], [0, 2], [1, 2]];
    for (var k = 0; k < 3; k++) {
        var diff = spend[pairs[k][0]].nullifier - spend[pairs[k][1]].nullifier;
        nullifierDiffInverse[k] <-- diff != 0 ? 1 / diff : 0;
        diff * nullifierDiffInverse[k] === 1;
    }

    // Main output j is in asset_j = assetId + s_j * (assetOut - assetId), and outValueOut[j] = s_j * value_j is the
    // part of it that counts in the output asset.
    signal outAsset[MAIN_OUT];
    signal outValueOut[MAIN_OUT];
    for (var j = 0; j < MAIN_OUT; j++) {
        outSelector[j] * (outSelector[j] - 1) === 0;
        outAsset[j] <== assetId + outSelector[j] * (assetOut - assetId);
        outValueOut[j] <== outSelector[j] * outValue[j];
    }

    // rho_j = H(rho; nf_0, nf_1, nf_fee, j): the sender cannot choose rho, and it is unique per output.
    component rho[5];
    component newNote[5];
    for (var j = 0; j < 5; j++) {
        rho[j] = Poseidon2Sponge(4, rhoTag());
        for (var i = 0; i < 3; i++) {
            rho[j].in[i] <== spend[i].nullifier;
        }
        rho[j].in[3] <== j;

        newNote[j] = NewNote();
        newNote[j].domain <== domain;
        if (j == FEE_OUT) {
            newNote[j].assetId <== feeAsset;
        } else {
            newNote[j].assetId <== outAsset[j];
        }
        newNote[j].value <== outValue[j];
        newNote[j].owner <== outOwner[j];
        newNote[j].rho <== rho[j].out;
        newNote[j].rcm <== outRcm[j];
        commitment[j] === newNote[j].commitment;
    }

    // Main lane, input asset. publicAmount is +amount (deposit) or r - amount (withdrawal, swap input); the sign bit
    // and a 128-bit magnitude rule out any other field element, so the balance below holds over the integers (every
    // term is below 2^128 and r > 2^254).
    publicAmountNegative * (publicAmountNegative - 1) === 0;
    signal publicAmountMagnitude <== publicAmount * (1 - 2 * publicAmountNegative);
    component magnitudeBits = Num2Bits(128);
    magnitudeBits.in <== publicAmountMagnitude;

    var mainOutIn = 0;
    var mainOutOut = 0;
    for (var j = 0; j < MAIN_OUT; j++) {
        mainOutIn += outValue[j] - outValueOut[j];
        mainOutOut += outValueOut[j];
    }
    inValue[0] + inValue[1] + publicAmount === mainOutIn;
    // A non-zero public amount moves the input asset and no other (proposal T4).
    publicAmount * (publicAsset - assetId) === 0;

    // Main lane, output asset: the output-asset notes add up to publicAmountOut, below 2^128 (each value is range
    // checked, so their sum is exact). It is 0 outside a swap, which leaves every output-asset note at value 0.
    publicAmountOut === mainOutOut;
    component amountOutBits = Num2Bits(128);
    amountOutBits.in <== publicAmountOut;
    // A non-zero public amount out is in the output asset and no other.
    publicAmountOut * (publicAssetOut - assetOut) === 0;

    // Fee lane, native coin: in = out + relayer fee + refund + the MOOR fee on the native coin that leaves through
    // this lane, each term below 2^128. The contract computes feeLaneMoorFee; the circuit only makes the notes pay it.
    component relayerFeeBits = Num2Bits(128);
    relayerFeeBits.in <== relayerFee;
    component refundBits = Num2Bits(128);
    refundBits.in <== refund;
    component feeLaneMoorFeeBits = Num2Bits(128);
    feeLaneMoorFeeBits.in <== feeLaneMoorFee;
    inValue[FEE_IN] === outValue[FEE_OUT] + relayerFee + refund + feeLaneMoorFee;

    // extDataHash is in no other constraint; the square keeps it bound by the proof.
    signal extDataHashSquare <== extDataHash * extDataHash;
}
