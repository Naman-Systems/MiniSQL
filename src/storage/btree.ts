import { MAX_PAYLOAD, decodePage, encodePage, encodedSize } from "./page.js";
import { Pager } from "./pager.js";

export type Key = number | string;

interface LeafNode {
  type: "leaf";
  keys: Key[];
  values: unknown[];
}

interface InternalNode {
  type: "internal";
  keys: Key[]; // separator keys; children.length === keys.length + 1
  children: number[];
}

type Node = LeafNode | InternalNode;

// Result bubbled up when a child splits: the parent must insert `key` pointing
// at the new right-hand page.
interface Split {
  key: Key;
  rightPageId: number;
}

// A persistent B-tree living inside a single file via the Pager. Keys are
// either all integers or all text (fixed per tree). Values are opaque JSON, so
// the same tree backs both table rows and secondary indexes.
//
// Splits happen when a node's encoded form no longer fits in one page — that
// keeps the split logic honest against the real storage limit rather than a
// made-up fan-out constant. Deletes remove the key without rebalancing; for a
// toy engine an occasionally under-full node is fine and range scans stay
// correct.
export class BTree {
  constructor(private pager: Pager) {}

  private compare(a: Key, b: Key): number {
    if (typeof a === "number" && typeof b === "number") return a - b;
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  }

  private read(pageId: number): Node {
    return decodePage<Node>(this.pager.readPage(pageId));
  }

  private write(pageId: number, node: Node): void {
    this.pager.writePage(pageId, encodePage(node));
  }

  get(key: Key): unknown | undefined {
    return this.getFrom(this.pager.readMeta().rootPageId, key);
  }

  private getFrom(pageId: number, key: Key): unknown | undefined {
    const node = this.read(pageId);
    if (node.type === "leaf") {
      const i = this.findInLeaf(node, key);
      return i >= 0 ? node.values[i] : undefined;
    }
    return this.getFrom(node.children[this.childIndex(node, key)], key);
  }

  insert(key: Key, value: unknown): void {
    const root = this.pager.readMeta().rootPageId;
    const split = this.insertInto(root, key, value);
    if (split) {
      // Root split: build a new root one level up.
      const newRoot: InternalNode = {
        type: "internal",
        keys: [split.key],
        children: [root, split.rightPageId],
      };
      const newRootId = this.pager.allocatePage();
      this.write(newRootId, newRoot);
      const meta = this.pager.readMeta();
      meta.rootPageId = newRootId;
      this.pager.writeMeta(meta);
    }
  }

  private insertInto(pageId: number, key: Key, value: unknown): Split | null {
    const node = this.read(pageId);
    if (node.type === "leaf") {
      const i = this.findInLeaf(node, key);
      if (i >= 0) {
        node.values[i] = value; // update in place
      } else {
        const pos = this.insertPos(node.keys, key);
        node.keys.splice(pos, 0, key);
        node.values.splice(pos, 0, value);
      }
      return this.writeMaybeSplit(pageId, node);
    }

    const ci = this.childIndex(node, key);
    const childSplit = this.insertInto(node.children[ci], key, value);
    if (!childSplit) return null;

    node.keys.splice(ci, 0, childSplit.key);
    node.children.splice(ci + 1, 0, childSplit.rightPageId);
    return this.writeMaybeSplit(pageId, node);
  }

  // Write the node back, splitting first if it no longer fits in its page.
  private writeMaybeSplit(pageId: number, node: Node): Split | null {
    if (encodedSize(node) <= MAX_PAYLOAD) {
      this.write(pageId, node);
      return null;
    }
    return node.type === "leaf" ? this.splitLeaf(pageId, node) : this.splitInternal(pageId, node);
  }

  private splitLeaf(pageId: number, node: LeafNode): Split {
    const mid = Math.floor(node.keys.length / 2);
    const right: LeafNode = {
      type: "leaf",
      keys: node.keys.slice(mid),
      values: node.values.slice(mid),
    };
    const left: LeafNode = {
      type: "leaf",
      keys: node.keys.slice(0, mid),
      values: node.values.slice(0, mid),
    };
    const rightId = this.pager.allocatePage();
    this.write(pageId, left);
    this.write(rightId, right);
    return { key: right.keys[0], rightPageId: rightId };
  }

  private splitInternal(pageId: number, node: InternalNode): Split {
    const mid = Math.floor(node.keys.length / 2);
    const upKey = node.keys[mid]; // middle key moves up, not duplicated
    const right: InternalNode = {
      type: "internal",
      keys: node.keys.slice(mid + 1),
      children: node.children.slice(mid + 1),
    };
    const left: InternalNode = {
      type: "internal",
      keys: node.keys.slice(0, mid),
      children: node.children.slice(0, mid + 1),
    };
    const rightId = this.pager.allocatePage();
    this.write(pageId, left);
    this.write(rightId, right);
    return { key: upKey, rightPageId: rightId };
  }

  delete(key: Key): boolean {
    return this.deleteFrom(this.pager.readMeta().rootPageId, key);
  }

  private deleteFrom(pageId: number, key: Key): boolean {
    const node = this.read(pageId);
    if (node.type === "leaf") {
      const i = this.findInLeaf(node, key);
      if (i < 0) return false;
      node.keys.splice(i, 1);
      node.values.splice(i, 1);
      this.write(pageId, node);
      return true;
    }
    return this.deleteFrom(node.children[this.childIndex(node, key)], key);
  }

  // In-order traversal, so results always come out sorted by key. `lo`/`hi` are
  // inclusive bounds; leave them undefined for a full scan.
  scan(lo?: Key, hi?: Key): Array<{ key: Key; value: unknown }> {
    const out: Array<{ key: Key; value: unknown }> = [];
    this.scanFrom(this.pager.readMeta().rootPageId, lo, hi, out);
    return out;
  }

  private scanFrom(
    pageId: number,
    lo: Key | undefined,
    hi: Key | undefined,
    out: Array<{ key: Key; value: unknown }>,
  ): void {
    const node = this.read(pageId);
    if (node.type === "leaf") {
      for (let i = 0; i < node.keys.length; i++) {
        const k = node.keys[i];
        if (lo !== undefined && this.compare(k, lo) < 0) continue;
        if (hi !== undefined && this.compare(k, hi) > 0) continue;
        out.push({ key: k, value: node.values[i] });
      }
      return;
    }
    for (let c = 0; c < node.children.length; c++) {
      // Prune subtrees that can't contain keys in range.
      if (hi !== undefined && c > 0 && this.compare(node.keys[c - 1], hi) > 0) break;
      if (lo !== undefined && c < node.keys.length && this.compare(node.keys[c], lo) < 0) continue;
      this.scanFrom(node.children[c], lo, hi, out);
    }
  }

  private findInLeaf(node: LeafNode, key: Key): number {
    for (let i = 0; i < node.keys.length; i++) {
      if (this.compare(node.keys[i], key) === 0) return i;
    }
    return -1;
  }

  private insertPos(keys: Key[], key: Key): number {
    let i = 0;
    while (i < keys.length && this.compare(keys[i], key) < 0) i++;
    return i;
  }

  private childIndex(node: InternalNode, key: Key): number {
    let i = 0;
    while (i < node.keys.length && this.compare(key, node.keys[i]) >= 0) i++;
    return i;
  }
}
