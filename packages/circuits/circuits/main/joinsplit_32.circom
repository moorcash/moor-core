pragma circom 2.2.3;

include "joinsplit.circom";

component main {public [
    root,
    nullifier,
    commitment,
    publicAmount,
    publicAsset,
    publicAmountOut,
    publicAssetOut,
    relayerFee,
    refund,
    feeLaneMoorFee,
    feeAsset,
    extDataHash,
    domain
]} = JoinSplit(32);
