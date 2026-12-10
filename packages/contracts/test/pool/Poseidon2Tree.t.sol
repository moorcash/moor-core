// SPDX-License-Identifier: GPL-3.0-only
// Experimental. Use at your own risk.
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IncrementalMerkleTree} from "../../src/libraries/IncrementalMerkleTree.sol";
import {MerkleZeros} from "../../src/libraries/MerkleZeros.sol";
import {Poseidon2T3} from "../../src/libraries/Poseidon2T3.sol";

contract TreeHarness {
    using IncrementalMerkleTree for IncrementalMerkleTree.Tree;

    IncrementalMerkleTree.Tree internal tree;

    constructor() {
        tree.init();
    }

    function insert(uint256[] memory leaves) external returns (uint256, uint256) {
        return tree.insert(leaves);
    }

    function root() external view returns (uint256) {
        return tree.root;
    }

    function nextIndex() external view returns (uint256) {
        return tree.nextIndex;
    }

    function setNextIndex(uint256 index) external {
        tree.nextIndex = index;
    }
}

contract HashHarness {
    function permute(uint256 a, uint256 b, uint256 c) external pure returns (uint256, uint256, uint256) {
        return Poseidon2T3.permute(a, b, c);
    }

    function compress(uint256 tag, uint256 l, uint256 r) external pure returns (uint256) {
        return Poseidon2T3.compress(tag, l, r);
    }

    function zero(uint256 h) external pure returns (uint256) {
        return MerkleZeros.zero(h);
    }

    function nodeTag(uint256 h) external pure returns (uint256) {
        return MerkleZeros.nodeTag(h);
    }
}

/// @notice The Solidity Poseidon2 and tree against vectors from the TypeScript reference in `packages/circuits`
///         (written by its `sol:poseidon` script).
contract Poseidon2TreeTest is Test {
    using stdJson for string;

    string internal json;
    HashHarness internal hasher;

    function setUp() public {
        json = vm.readFile("test/fixtures/poseidon2-vectors.json");
        hasher = new HashHarness();
    }

    function test_permutationMatchesReference() public view {
        uint256 count = abi.decode(json.parseRaw(".permutation"), (bytes[])).length;
        assertEq(count, 5);
        for (uint256 i; i < count; ++i) {
            string memory key = string.concat(".permutation[", vm.toString(i), "]");
            uint256[] memory input = json.readUintArray(string.concat(key, ".input"));
            uint256[] memory output = json.readUintArray(string.concat(key, ".output"));
            (uint256 a, uint256 b, uint256 c) = hasher.permute(input[0], input[1], input[2]);
            assertEq(a, output[0]);
            assertEq(b, output[1]);
            assertEq(c, output[2]);
        }
    }

    function test_compressMatchesReference() public view {
        for (uint256 i; i < 9; ++i) {
            string memory key = string.concat(".compress[", vm.toString(i), "]");
            uint256 out = hasher.compress(
                json.readUint(string.concat(key, ".tag")),
                json.readUint(string.concat(key, ".left")),
                json.readUint(string.concat(key, ".right"))
            );
            assertEq(out, json.readUint(string.concat(key, ".out")));
        }
    }

    function test_zeroHashesAndTagsMatchReference() public view {
        uint256[] memory zeros = json.readUintArray(".zeros");
        uint256[] memory tags = json.readUintArray(".nodeTags");
        assertEq(zeros.length, 33);
        for (uint256 h; h <= 32; ++h) {
            assertEq(hasher.zero(h), zeros[h]);
        }
        for (uint256 h; h < 32; ++h) {
            assertEq(hasher.nodeTag(h), tags[h]);
            assertEq(hasher.compress(tags[h], zeros[h], zeros[h]), zeros[h + 1]);
        }
        assertEq(MerkleZeros.EMPTY_ROOT, zeros[32]);
    }

    function test_rejectsNonFieldInputs() public {
        uint256 r = Poseidon2T3.R;
        vm.expectRevert(abi.encodeWithSelector(Poseidon2T3.NotAFieldElement.selector, r));
        hasher.compress(1, r, 0);
        vm.expectRevert(abi.encodeWithSelector(MerkleZeros.HeightOutOfRange.selector, 33));
        hasher.zero(33);
        vm.expectRevert(abi.encodeWithSelector(MerkleZeros.HeightOutOfRange.selector, 32));
        hasher.nodeTag(32);
    }

    function test_treeRootsMatchReferenceAfterEveryBatch() public {
        TreeHarness tree = new TreeHarness();
        assertEq(tree.root(), MerkleZeros.EMPTY_ROOT);
        uint256 next;
        for (uint256 i; i < 28; ++i) {
            string memory key = string.concat(".batches[", vm.toString(i), "]");
            uint256[] memory leaves = json.readUintArray(string.concat(key, ".leaves"));
            (uint256 first, uint256 root) = tree.insert(leaves);
            assertEq(first, next);
            next += leaves.length;
            assertEq(
                root, json.readUint(string.concat(key, ".root")), string.concat("root after batch ", vm.toString(i))
            );
            assertEq(tree.root(), root);
        }
        assertEq(tree.nextIndex(), 71);
    }

    function test_batchOfThreeEqualsThreeSingles() public {
        TreeHarness batched = new TreeHarness();
        TreeHarness single = new TreeHarness();
        uint256[] memory leaves = json.readUintArray(".batches[2].leaves");
        for (uint256 round; round < 6; ++round) {
            batched.insert(leaves);
            for (uint256 i; i < 3; ++i) {
                uint256[] memory one = new uint256[](1);
                one[0] = leaves[i];
                single.insert(one);
            }
            assertEq(batched.root(), single.root());
        }
    }

    function test_rejectsEmptyBatchNonFieldLeafAndFullTree() public {
        TreeHarness tree = new TreeHarness();
        vm.expectRevert(IncrementalMerkleTree.EmptyBatch.selector);
        tree.insert(new uint256[](0));

        uint256[] memory leaves = new uint256[](1);
        leaves[0] = Poseidon2T3.R;
        vm.expectRevert(abi.encodeWithSelector(IncrementalMerkleTree.NotAFieldElement.selector, Poseidon2T3.R));
        tree.insert(leaves);

        tree.setNextIndex((1 << 32) - 2);
        vm.expectRevert(IncrementalMerkleTree.TreeFull.selector);
        tree.insert(new uint256[](3));
    }

    function test_gas_batchOfThree() public {
        TreeHarness tree = new TreeHarness();
        uint256[] memory leaves = json.readUintArray(".batches[2].leaves");
        tree.insert(leaves);
        uint256 before = gasleft();
        tree.insert(leaves);
        emit log_named_uint("gas: insert 3 leaves (warm slots)", before - gasleft());
        before = gasleft();
        uint256 r = hasher.compress(1, 2, 3);
        emit log_named_uint("gas: one compression (external call)", before - gasleft());
        r;
    }
}
