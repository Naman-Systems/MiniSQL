import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BTree } from "../src/storage/btree.js";
import { Pager } from "../src/storage/pager.js";

describe("BTree", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "minisql-btree-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function newTree(): { tree: BTree; pager: Pager } {
    const pager = Pager.open(join(dir, "t.db"), "int");
    return { tree: new BTree(pager), pager };
  }

  it("stores and retrieves a value", () => {
    const { tree } = newTree();
    tree.insert(1, { name: "ada" });
    expect(tree.get(1)).toEqual({ name: "ada" });
    expect(tree.get(2)).toBeUndefined();
  });

  it("overwrites an existing key", () => {
    const { tree } = newTree();
    tree.insert(1, "old");
    tree.insert(1, "new");
    expect(tree.get(1)).toBe("new");
  });

  it("keeps keys in sorted order across many splits", () => {
    const { tree } = newTree();
    // Insert out of order; enough rows to force the root to split repeatedly.
    const keys = [];
    for (let i = 0; i < 2000; i++) keys.push((i * 7919) % 10007);
    for (const k of keys) tree.insert(k, `v${k}`);

    const scanned = tree.scan().map((e) => e.key);
    const sorted = [...scanned].sort((a, b) => (a as number) - (b as number));
    expect(scanned).toEqual(sorted);
    expect(new Set(scanned).size).toBe(scanned.length);
  });

  it("survives being reopened from disk", () => {
    const { tree, pager } = newTree();
    for (let i = 0; i < 500; i++) tree.insert(i, `v${i}`);
    pager.close();

    const reopened = new BTree(Pager.open(join(dir, "t.db"), "int"));
    expect(reopened.get(400)).toBe("v400");
    expect(reopened.scan().length).toBe(500);
  });

  it("range scans return the correct window in order", () => {
    const { tree } = newTree();
    for (let i = 0; i < 300; i++) tree.insert(i, i);
    const window = tree.scan(100, 105).map((e) => e.key);
    expect(window).toEqual([100, 101, 102, 103, 104, 105]);
  });

  it("deletes a key without disturbing its neighbours", () => {
    const { tree } = newTree();
    for (let i = 0; i < 300; i++) tree.insert(i, i);
    expect(tree.delete(150)).toBe(true);
    expect(tree.get(150)).toBeUndefined();
    expect(tree.get(149)).toBe(149);
    expect(tree.get(151)).toBe(151);
    expect(tree.scan().length).toBe(299);
  });

  it("supports text keys in sorted order", () => {
    const pager = Pager.open(join(dir, "text.db"), "text");
    const tree = new BTree(pager);
    for (const w of ["pear", "apple", "cherry", "banana", "date"]) tree.insert(w, w);
    expect(tree.scan().map((e) => e.key)).toEqual(["apple", "banana", "cherry", "date", "pear"]);
  });
});
