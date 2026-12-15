import { assertFieldElement } from './field';
import { compress, hash, tag } from './hash';

/** Depth of the one tree per chain (proposal T4): 2^32 leaves. */
export const TREE_DEPTH = 32;

export const EMPTY_LEAF_TAG = tag('MOOR/v1/empty-leaf');

/** Tag of a node whose children sit at `height` (0 = leaves): `MOOR/v1/node/L00` .. `L31`. */
export function nodeTag(height: number): bigint {
  if (!Number.isInteger(height) || height < 0 || height >= TREE_DEPTH) {
    throw new RangeError(`node height must be 0 to ${TREE_DEPTH - 1}`);
  }
  return tag(`MOOR/v1/node/L${String(height).padStart(2, '0')}`);
}

export function hashNode(height: number, left: bigint, right: bigint): bigint {
  return compress(nodeTag(height), left, right);
}

/** Z_0 = H(empty-leaf; 0) and Z_{h+1} = node(h; Z_h, Z_h), so Z_h is the root of an empty subtree of height h. */
export function zeroHashes(depth = TREE_DEPTH): bigint[] {
  const zeros = [hash(EMPTY_LEAF_TAG, [0n])];
  for (let h = 0; h < depth; h++) zeros.push(hashNode(h, zeros[h]!, zeros[h]!));
  return zeros;
}

export interface MerklePath {
  leaf: bigint;
  index: number;
  /** Sibling at each height, leaf level first. */
  pathElements: bigint[];
  /** Bit h of the index: 1 when the running node is the right child at height h. */
  pathIndices: (0 | 1)[];
}

export function rootFromPath(
  leaf: bigint,
  pathElements: readonly bigint[],
  pathIndices: readonly number[],
): bigint {
  if (pathElements.length !== pathIndices.length) {
    throw new RangeError('path elements and indices differ in length');
  }
  let node = assertFieldElement(leaf, 'leaf');
  pathElements.forEach((sibling, h) => {
    const bit = pathIndices[h];
    if (bit !== 0 && bit !== 1) throw new RangeError(`path index ${h} is not a bit`);
    node = bit === 1 ? hashNode(h, sibling, node) : hashNode(h, node, sibling);
  });
  return node;
}

/**
 * Append-only Merkle tree with the zero table for empty subtrees, the off-chain twin of the per-chain tree.
 * Stores every node, so it can return the path of any leaf; memory grows with the number of leaves, not 2^depth.
 */
export class IncrementalMerkleTree {
  readonly depth: number;
  readonly zeros: readonly bigint[];
  private readonly levels: bigint[][];

  constructor(depth = TREE_DEPTH) {
    if (!Number.isInteger(depth) || depth < 1 || depth > TREE_DEPTH) {
      throw new RangeError(`depth must be 1 to ${TREE_DEPTH}`);
    }
    this.depth = depth;
    this.zeros = zeroHashes(depth);
    this.levels = Array.from({ length: depth + 1 }, () => []);
  }

  get size(): number {
    return this.levels[0]!.length;
  }

  get root(): bigint {
    return this.levels[this.depth]![0] ?? this.zeros[this.depth]!;
  }

  /** Appends a leaf, updates the nodes on its path and returns its index. */
  insert(leaf: bigint): number {
    const index = this.size;
    if (index >= 2 ** this.depth) throw new RangeError('tree is full');
    this.levels[0]!.push(assertFieldElement(leaf, 'leaf'));

    let position = index;
    for (let h = 0; h < this.depth; h++) {
      const isRight = position % 2 === 1;
      const sibling = this.node(h, isRight ? position - 1 : position + 1);
      const current = this.levels[h]![position]!;
      const parent = Math.floor(position / 2);
      this.levels[h + 1]![parent] = isRight
        ? hashNode(h, sibling, current)
        : hashNode(h, current, sibling);
      position = parent;
    }
    return index;
  }

  /** Index of the first leaf equal to `leaf`, or -1 when the tree does not hold it. */
  indexOf(leaf: bigint): number {
    return this.levels[0]!.indexOf(leaf);
  }

  path(index: number): MerklePath {
    if (!Number.isInteger(index) || index < 0 || index >= this.size) {
      throw new RangeError(`no leaf at index ${index}`);
    }
    const pathElements: bigint[] = [];
    const pathIndices: (0 | 1)[] = [];
    let position = index;
    for (let h = 0; h < this.depth; h++) {
      const bit = (position % 2) as 0 | 1;
      pathIndices.push(bit);
      pathElements.push(this.node(h, bit === 1 ? position - 1 : position + 1));
      position = Math.floor(position / 2);
    }
    return { leaf: this.levels[0]![index]!, index, pathElements, pathIndices };
  }

  private node(height: number, position: number): bigint {
    return this.levels[height]![position] ?? this.zeros[height]!;
  }
}
