// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {MerkleZeros} from "./MerkleZeros.sol";
import {Poseidon2T3} from "./Poseidon2T3.sol";

/// @title Append-only depth-32 Merkle tree with Poseidon2 node hashes
/// @notice The on-chain twin of `IncrementalMerkleTree` in `packages/circuits/src/merkle.ts`: leaves fill positions
///         0, 1, 2, ... in order, empty subtrees are the zero hashes of `MerkleZeros`, and the node at height h + 1 is
///         compress(tag(MOOR/v1/node/L<h>), left, right). After any sequence of inserts the root equals the
///         TypeScript tree's root after the same leaves.
/// @dev Keeps one stored node per height, `filledSubtrees[h]`: the complete left sibling the next insert at height h
///      needs. A batch of leaves is inserted level by level, so a batch of three costs about
///      34 hashes instead of the 96 of three single inserts. A stored node is only written once its subtree is full,
///      which is the only state any later insert reads.
library IncrementalMerkleTree {
    uint256 internal constant DEPTH = MerkleZeros.DEPTH;
    uint256 internal constant CAPACITY = 2 ** DEPTH;

    struct Tree {
        uint256 nextIndex;
        uint256 root;
        uint256[32] filledSubtrees;
    }

    error TreeFull();
    error EmptyBatch();
    error NotAFieldElement(uint256 leaf);

    function init(Tree storage tree) internal {
        tree.root = MerkleZeros.EMPTY_ROOT;
    }

    /// @notice Appends `leaves` at the next free positions, in order.
    /// @return firstIndex Position of `leaves[0]`.
    /// @return root The new root.
    function insert(Tree storage tree, uint256[] memory leaves) internal returns (uint256 firstIndex, uint256 root) {
        uint256 count = leaves.length;
        if (count == 0) revert EmptyBatch();
        firstIndex = tree.nextIndex;
        if (count > CAPACITY - firstIndex) revert TreeFull();

        uint256[] memory nodes = new uint256[](count);
        for (uint256 i; i < count; ++i) {
            if (leaves[i] >= Poseidon2T3.R) revert NotAFieldElement(leaves[i]);
            nodes[i] = leaves[i];
        }

        // [first, last] are the positions at height h whose nodes this batch changes; nodes[i] is position first + i.
        uint256 first = firstIndex;
        uint256 last = firstIndex + count - 1;
        for (uint256 h; h < DEPTH; ++h) {
            (first, last) = _hashLevel(tree, nodes, h, first, last, firstIndex + count);
        }

        root = nodes[0];
        tree.root = root;
        tree.nextIndex = firstIndex + count;
    }

    /// @dev Replaces nodes[0 ..] (height h, positions first .. last) with their parents at height h + 1 and returns the
    ///      parents' position range.
    function _hashLevel(
        Tree storage tree,
        uint256[] memory nodes,
        uint256 h,
        uint256 first,
        uint256 last,
        uint256 leafCount
    ) private returns (uint256, uint256) {
        // Only the first parent can have a left child from before the batch, and only when `first` is odd.
        uint256 storedLeft = first & 1 == 1 ? tree.filledSubtrees[h] : 0;
        // Keep the rightmost even node once its subtree is complete: it is the left sibling the next batch reads.
        uint256 lastEven = last & ~uint256(1);
        if (lastEven >= first && leafCount >= (lastEven + 1) << h) tree.filledSubtrees[h] = nodes[lastEven - first];
        return _parents(nodes, h, first, last, storedLeft);
    }

    function _parents(uint256[] memory nodes, uint256 h, uint256 first, uint256 last, uint256 storedLeft)
        private
        pure
        returns (uint256 parentFirst, uint256 parentLast)
    {
        uint256 tag = MerkleZeros.nodeTag(h);
        parentFirst = first >> 1;
        parentLast = last >> 1;
        for (uint256 parent = parentFirst; parent <= parentLast; ++parent) {
            uint256 leftPos = parent << 1;
            uint256 left = leftPos >= first ? nodes[leftPos - first] : storedLeft;
            uint256 right = leftPos < last ? nodes[leftPos + 1 - first] : MerkleZeros.zero(h);
            nodes[parent - parentFirst] = Poseidon2T3.compress(tag, left, right);
        }
    }
}
