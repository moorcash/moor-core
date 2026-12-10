pragma circom 2.2.3;

include "joinsplit.circom";

component main {public [
    root,
    nullifier,
    commitment,
    publicAmount,
    publicAsset,
    relayerFee,
    refund,
    feeAsset,
    extDataHash,
    domain
]} = JoinSplit(32);
