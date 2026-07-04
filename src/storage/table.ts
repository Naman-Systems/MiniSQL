import { BTree, Key } from "./btree.js";
import { Pager } from "./pager.js";
import { Row, TableSchema, Value } from "../types.js";

// A table is a b-tree keyed by primary key, with the whole row stored as the
// value. Nothing clever: this class just gives the b-tree a row-shaped API so
// the rest of the engine never touches keys directly.
export class Table {
  readonly tree: BTree;

  constructor(
    readonly schema: TableSchema,
    private pager: Pager,
  ) {
    this.tree = new BTree(pager);
  }

  static open(schema: TableSchema, path: string): Table {
    const keyType = keyTypeFor(schema);
    return new Table(schema, Pager.open(path, keyType));
  }

  keyOf(row: Row): Key {
    return row[this.schema.primaryKey];
  }

  get(pk: Value): Row | undefined {
    return this.tree.get(pk) as Row | undefined;
  }

  put(row: Row): void {
    this.tree.insert(this.keyOf(row), row);
  }

  remove(pk: Value): boolean {
    return this.tree.delete(pk);
  }

  scan(): Row[] {
    return this.tree.scan().map((e) => e.value as Row);
  }

  close(): void {
    this.pager.close();
  }
}

export function keyTypeFor(schema: TableSchema): "int" | "text" {
  const pk = schema.columns.find((c) => c.name === schema.primaryKey);
  return pk && pk.type === "TEXT" ? "text" : "int";
}
