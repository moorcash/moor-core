import { describe, expect, it } from 'vitest';

import {
  EMPTY_LEAF_TAG,
  IncrementalMerkleTree,
  TREE_DEPTH,
  hash,
  hashNode,
  nodeTag,
  rootFromPath,
  tag,
  zeroHashes,
} from '../src/index';
import { fieldElements } from './inputs';

/** Recomputes the root level by level from the full leaf list, as a check on the incremental updates. */
function naiveRoot(leaves: bigint[], depth: number): bigint {
  const zeros = zeroHashes(depth);
  let level = leaves;
  for (let h = 0; h < depth; h++) {
    const next: bigint[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(hashNode(h, level[i]!, level[i + 1] ?? zeros[h]!));
    }
    level = next.length > 0 ? next : [zeros[h + 1]!];
  }
  return level[0]!;
}

describe('zero table', () => {
  it('starts from H(empty-leaf; 0) and doubles up per level', () => {
    const zeros = zeroHashes();
    expect(zeros).toHaveLength(TREE_DEPTH + 1);
    expect(zeros[0]).toBe(hash(tag('MOOR/v1/empty-leaf'), [0n]));
    expect(EMPTY_LEAF_TAG).toBe(tag('MOOR/v1/empty-leaf'));
    for (let h = 0; h < TREE_DEPTH; h++) {
      expect(zeros[h + 1]).toBe(hashNode(h, zeros[h]!, zeros[h]!));
    }
  });

  it('names node tags by the height of their children', () => {
    expect(nodeTag(0)).toBe(tag('MOOR/v1/node/L00'));
    expect(nodeTag(31)).toBe(tag('MOOR/v1/node/L31'));
    expect(() => nodeTag(32)).toThrow(RangeError);
  });
});

describe('IncrementalMerkleTree', () => {
  it('has the empty-subtree root before any insert', () => {
    const tree = new IncrementalMerkleTree();
    expect(tree.root).toBe(zeroHashes()[TREE_DEPTH]);
    expect(tree.size).toBe(0);
  });

  it('matches a from-scratch computation after every insert', () => {
    const leaves = fieldElements('tree', 9);
    const tree = new IncrementalMerkleTree(5);
    leaves.forEach((leaf, i) => {
      expect(tree.insert(leaf)).toBe(i);
      expect(tree.root).toBe(naiveRoot(leaves.slice(0, i + 1), 5));
    });
  });

  it('returns depth-32 paths that recompute the root for every leaf', () => {
    const tree = new IncrementalMerkleTree();
    const leaves = fieldElements('paths', 6);
    leaves.forEach((leaf) => tree.insert(leaf));
    for (let i = 0; i < leaves.length; i++) {
      const path = tree.path(i);
      expect(path.pathElements).toHaveLength(TREE_DEPTH);
      expect(path.pathIndices.slice(0, 3)).toEqual([i & 1, (i >> 1) & 1, (i >> 2) & 1]);
      expect(rootFromPath(path.leaf, path.pathElements, path.pathIndices)).toBe(tree.root);
    }
  });

  it('rejects a wrong leaf, a non-bit index, a full tree and a missing leaf', () => {
    const tree = new IncrementalMerkleTree(2);
    [1n, 2n, 3n, 4n].forEach((leaf) => tree.insert(leaf));
    const path = tree.path(1);
    expect(rootFromPath(5n, path.pathElements, path.pathIndices)).not.toBe(tree.root);
    expect(() => rootFromPath(2n, path.pathElements, [2, 0])).toThrow(RangeError);
    expect(() => tree.insert(5n)).toThrow(RangeError);
    expect(() => tree.path(4)).toThrow(RangeError);
  });
});
