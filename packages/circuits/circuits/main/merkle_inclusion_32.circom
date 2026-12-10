pragma circom 2.2.3;

include "merkle.circom";

component main {public [root]} = MerkleInclusion(32);
