import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BTree, Key } from "./storage/btree.js";
import { Pager } from "./storage/pager.js";
import { Table, keyTypeFor } from "./storage/table.js";
import { parse } from "./sql/parser.js";
import {
  CreateIndexStmt,
  CreateTableStmt,
  DeleteStmt,
  InsertStmt,
  SelectStmt,
  Statement,
  UpdateStmt,
} from "./sql/ast.js";
import { ReplRecord } from "./replication/protocol.js";
import { LockManager } from "./txn/lockManager.js";
import { Transaction, TransactionManager, WriteOp } from "./txn/transactionManager.js";
import { Wal, WalRecord } from "./txn/wal.js";
import { IndexSchema, Row, TableSchema, Value } from "./types.js";

export class PrimaryKeyError extends Error {}
export class SqlError extends Error {}

export interface Result {
  rows?: Row[];
  message?: string;
}

interface Catalog {
  tables: TableSchema[];
  indexes: IndexSchema[];
}

interface IndexHandle {
  schema: IndexSchema;
  tree: BTree;
  pager: Pager;
}

// The engine glues the pieces together: it owns the on-disk tables and indexes,
// the write-ahead log, the lock manager, and the transaction lifecycle. SQL
// text goes in, results come out. Durability and isolation are enforced here at
// commit time; the storage layer below stays oblivious to transactions.
export class Engine {
  private tables = new Map<string, Table>();
  private indexes = new Map<string, IndexHandle>();
  private rowIds = new Map<string, number>();
  private txns = new TransactionManager();
  private currentTxn: Transaction | null = null;
  private subscribers: Array<(records: ReplRecord[]) => void> = [];
  private replicaMode = false;
  private lastAppliedLsn = -1;

  private constructor(
    private dir: string,
    private catalog: Catalog,
    private wal: Wal,
    private locks: LockManager,
  ) {}

  static open(dir: string, lockTimeoutMs = 2000): Engine {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const catalog = loadCatalog(dir);
    const wal = new Wal(join(dir, "wal.log"));
    const engine = new Engine(dir, catalog, wal, new LockManager(lockTimeoutMs));

    for (const schema of catalog.tables) engine.openTable(schema);
    for (const idx of catalog.indexes) engine.openIndex(idx);
    engine.recover();
    return engine;
  }

  // --- public API ---

  async exec(sql: string): Promise<Result> {
    const stmt = parse(sql);
    switch (stmt.type) {
      case "begin":
        if (this.currentTxn) throw new SqlError("transaction already in progress");
        this.currentTxn = this.txns.begin();
        return { message: "BEGIN" };
      case "commit":
        return this.commitCurrent();
      case "rollback":
        return this.rollbackCurrent();
      default:
        return this.run(stmt);
    }
  }

  begin(): Transaction {
    return this.txns.begin();
  }

  async commit(txn: Transaction): Promise<void> {
    await this.doCommit(txn);
  }

  rollback(txn: Transaction): void {
    this.doRollback(txn);
  }

  // Run a statement inside an explicit transaction handle (used for concurrent
  // transaction tests and the lower-level API).
  async runIn(txn: Transaction, sql: string): Promise<Result> {
    return this.run(parse(sql), txn);
  }

  close(): void {
    this.wal.close();
    for (const t of this.tables.values()) t.close();
    for (const i of this.indexes.values()) i.pager.close();
  }

  // --- replication API ---

  // Register a listener fired with the records of each committed transaction,
  // in log order. The master stream uses this to push changes to replicas.
  subscribe(cb: (records: ReplRecord[]) => void): void {
    this.subscribers.push(cb);
  }

  catalogSnapshot(): { tables: TableSchema[]; indexes: IndexSchema[] } {
    return {
      tables: structuredClone(this.catalog.tables),
      indexes: structuredClone(this.catalog.indexes),
    };
  }

  // Every committed data change on this node, oldest first. Sent to a replica
  // when it first connects so it can catch up to the master's current state.
  committedRecords(): ReplRecord[] {
    return Wal.committedRecords(join(this.dir, "wal.log")).map((r) => ({
      lsn: r.lsn,
      table: (r as { table: string }).table,
      key: (r as { key: Value }).key,
      kind: r.op === "put" ? "put" : "delete",
      row: r.op === "put" ? r.row : undefined,
    }));
  }

  // Mark this node as a read-only replica. Client writes are rejected until it
  // is promoted during failover.
  markReplica(): void {
    this.replicaMode = true;
  }

  promote(): void {
    this.replicaMode = false;
  }

  isReplica(): boolean {
    return this.replicaMode;
  }

  lastApplied(): number {
    return this.lastAppliedLsn;
  }

  // Create any tables/indexes from the master's catalog that don't exist yet.
  applyCatalog(snapshot: { tables: TableSchema[]; indexes: IndexSchema[] }): void {
    for (const schema of snapshot.tables) {
      if (this.tables.has(schema.name)) continue;
      this.catalog.tables.push(schema);
      this.openTable(schema);
    }
    for (const idx of snapshot.indexes) {
      if (this.indexes.has(idx.name)) continue;
      this.catalog.indexes.push(idx);
      this.openIndex(idx);
    }
    this.saveCatalog();
  }

  // Apply a replicated record from the master. Idempotent: records at or below
  // the last applied LSN are ignored, so reconnects and re-sends are safe.
  applyReplicated(record: ReplRecord): void {
    if (record.lsn <= this.lastAppliedLsn) return;
    this.applyOp({ table: record.table, key: record.key, kind: record.kind, row: record.row });
    this.lastAppliedLsn = record.lsn;
  }

  // --- statement dispatch ---

  private async run(stmt: Statement, explicit?: Transaction): Promise<Result> {
    switch (stmt.type) {
      case "create_table":
        return this.createTable(stmt);
      case "create_index":
        return this.createIndex(stmt);
      case "insert":
      case "update":
      case "delete":
      case "select":
        return this.runData(stmt, explicit);
      default:
        throw new SqlError(`cannot execute ${(stmt as Statement).type} here`);
    }
  }

  // DML/queries run in a transaction. If the caller didn't supply one and no
  // BEGIN is active, we wrap the statement in an implicit auto-commit txn.
  private async runData(stmt: Statement, explicit?: Transaction): Promise<Result> {
    if (this.replicaMode && stmt.type !== "select") {
      throw new SqlError("this node is a read-only replica; writes are rejected");
    }
    const txn = explicit ?? this.currentTxn;
    if (txn) return this.execData(stmt, txn);

    const auto = this.txns.begin();
    try {
      const result = await this.execData(stmt, auto);
      if (stmt.type !== "select") await this.doCommit(auto);
      else this.doRollback(auto);
      return result;
    } catch (err) {
      this.doRollback(auto);
      throw err;
    }
  }

  private async execData(stmt: Statement, txn: Transaction): Promise<Result> {
    switch (stmt.type) {
      case "insert":
        return this.execInsert(stmt, txn);
      case "select":
        return this.execSelect(stmt, txn);
      case "update":
        return this.execUpdate(stmt, txn);
      case "delete":
        return this.execDelete(stmt, txn);
      default:
        throw new SqlError(`unexpected statement ${stmt.type}`);
    }
  }

  // --- DDL ---

  private createTable(stmt: CreateTableStmt): Result {
    if (this.tables.has(stmt.name)) throw new SqlError(`table ${stmt.name} already exists`);

    const declaredPk = stmt.columns.find((c) => c.primaryKey);
    const schema: TableSchema = {
      name: stmt.name,
      columns: stmt.columns.map((c) => ({ name: c.name, type: c.type, primaryKey: c.primaryKey })),
      primaryKey: declaredPk ? declaredPk.name : "_rowid",
    };
    this.catalog.tables.push(schema);
    this.openTable(schema);
    this.saveCatalog();
    return { message: `CREATE TABLE ${stmt.name}` };
  }

  private createIndex(stmt: CreateIndexStmt): Result {
    const table = this.mustTable(stmt.table);
    if (!table.schema.columns.some((c) => c.name === stmt.column)) {
      throw new SqlError(`column ${stmt.column} does not exist on ${stmt.table}`);
    }
    if (this.indexes.has(stmt.name)) throw new SqlError(`index ${stmt.name} already exists`);

    const idx: IndexSchema = { name: stmt.name, table: stmt.table, column: stmt.column };
    this.catalog.indexes.push(idx);
    this.openIndex(idx);
    this.saveCatalog();

    // Backfill from existing rows.
    const handle = this.indexes.get(idx.name)!;
    for (const row of table.scan()) addToIndex(handle.tree, row[idx.column], table.keyOf(row));
    return { message: `CREATE INDEX ${stmt.name}` };
  }

  // --- DML ---

  private async execInsert(stmt: InsertStmt, txn: Transaction): Promise<Result> {
    const table = this.mustTable(stmt.table);
    const schema = table.schema;

    const cols = stmt.columns ?? schema.columns.map((c) => c.name);
    if (cols.length !== stmt.values.length) {
      throw new SqlError("column count does not match value count");
    }

    const row: Row = {};
    for (let i = 0; i < cols.length; i++) {
      const col = schema.columns.find((c) => c.name === cols[i]);
      if (!col) throw new SqlError(`unknown column ${cols[i]}`);
      row[col.name] = coerce(col.type, stmt.values[i], col.name);
    }

    if (schema.primaryKey === "_rowid") {
      row._rowid = this.nextRowId(schema.name);
    } else if (!(schema.primaryKey in row)) {
      throw new SqlError(`missing primary key ${schema.primaryKey}`);
    }

    const key = row[schema.primaryKey];
    await this.locks.acquire(Transaction.key(schema.name, key), txn.id, "X");
    if (this.visibleRow(txn, schema.name, key)) {
      throw new PrimaryKeyError(`duplicate primary key ${key} in ${schema.name}`);
    }
    txn.stage({ table: schema.name, key, kind: "put", row });
    return { message: "INSERT 1" };
  }

  private async execSelect(stmt: SelectStmt, txn: Transaction): Promise<Result> {
    const table = this.mustTable(stmt.table);
    const rows = await this.matchingRows(stmt.table, txn, stmt.where?.column, stmt.where?.value);
    const projected = rows.map((r) => this.project(table.schema, r, stmt.columns));
    return { rows: projected };
  }

  private async execUpdate(stmt: UpdateStmt, txn: Transaction): Promise<Result> {
    const table = this.mustTable(stmt.table);
    const schema = table.schema;
    const col = schema.columns.find((c) => c.name === stmt.column);
    if (!col) throw new SqlError(`unknown column ${stmt.column}`);
    const newVal = coerce(col.type, stmt.value, col.name);

    const rows = await this.matchingRows(stmt.table, txn, stmt.where?.column, stmt.where?.value);
    for (const row of rows) {
      const oldKey = row[schema.primaryKey];
      const updated: Row = { ...row, [stmt.column]: newVal };
      const newKey = updated[schema.primaryKey];
      await this.locks.acquire(Transaction.key(schema.name, oldKey), txn.id, "X");
      if (newKey !== oldKey) {
        await this.locks.acquire(Transaction.key(schema.name, newKey), txn.id, "X");
        if (this.visibleRow(txn, schema.name, newKey)) {
          throw new PrimaryKeyError(`duplicate primary key ${newKey} in ${schema.name}`);
        }
        txn.stage({ table: schema.name, key: oldKey, kind: "delete" });
      }
      txn.stage({ table: schema.name, key: newKey, kind: "put", row: updated });
    }
    return { message: `UPDATE ${rows.length}` };
  }

  private async execDelete(stmt: DeleteStmt, txn: Transaction): Promise<Result> {
    const table = this.mustTable(stmt.table);
    const rows = await this.matchingRows(stmt.table, txn, stmt.where?.column, stmt.where?.value);
    for (const row of rows) {
      const key = row[table.schema.primaryKey];
      await this.locks.acquire(Transaction.key(table.schema.name, key), txn.id, "X");
      txn.stage({ table: table.schema.name, key, kind: "delete" });
    }
    return { message: `DELETE ${rows.length}` };
  }

  // Rows visible to a transaction, matching an optional `col = value` filter.
  // Uses a primary-key point lookup or a secondary index when it can, and
  // overlays the transaction's own uncommitted writes so it reads its writes.
  private async matchingRows(
    tableName: string,
    txn: Transaction,
    whereCol?: string,
    whereVal?: Value,
  ): Promise<Row[]> {
    const table = this.mustTable(tableName);
    const schema = table.schema;
    const candidates = new Set<Value>();

    if (whereCol && whereCol === schema.primaryKey) {
      candidates.add(whereVal!);
    } else if (whereCol && this.indexFor(tableName, whereCol)) {
      for (const pk of this.indexLookup(tableName, whereCol, whereVal!)) candidates.add(pk);
    } else {
      for (const row of table.scan()) candidates.add(row[schema.primaryKey]);
    }
    // The committed candidate set can miss rows the transaction just staged, so
    // fold in every key this transaction has touched for the table.
    for (const op of txn.writes.values()) {
      if (op.table === tableName) candidates.add(op.key);
    }

    const out: Row[] = [];
    for (const key of candidates) {
      const row = this.visibleRow(txn, tableName, key);
      if (!row) continue;
      if (whereCol && row[whereCol] !== whereVal) continue;
      out.push(row);
    }
    return out;
  }

  private visibleRow(txn: Transaction, tableName: string, key: Value): Row | undefined {
    const pending = txn.pending(tableName, key);
    if (pending) return pending.kind === "delete" ? undefined : pending.row;
    return this.mustTable(tableName).get(key);
  }

  // --- commit / rollback ---

  private async commitCurrent(): Promise<Result> {
    if (!this.currentTxn) throw new SqlError("no transaction in progress");
    const txn = this.currentTxn;
    this.currentTxn = null;
    await this.doCommit(txn);
    return { message: "COMMIT" };
  }

  private rollbackCurrent(): Result {
    if (!this.currentTxn) throw new SqlError("no transaction in progress");
    this.doRollback(this.currentTxn);
    this.currentTxn = null;
    return { message: "ROLLBACK" };
  }

  private async doCommit(txn: Transaction): Promise<void> {
    // Final primary-key guard, then durability: WAL is written and fsynced
    // BEFORE any page is touched. That ordering is the whole point of a WAL.
    for (const op of txn.writes.values()) {
      if (op.kind === "put" && this.wasInsert(txn, op) && this.mustTable(op.table).get(op.key)) {
        this.doRollback(txn);
        throw new PrimaryKeyError(`duplicate primary key ${op.key} in ${op.table}`);
      }
    }

    this.wal.append({ txn: txn.id, op: "begin" });
    const records: ReplRecord[] = [];
    for (const op of txn.writes.values()) {
      const lsn =
        op.kind === "put"
          ? this.wal.append({ txn: txn.id, op: "put", table: op.table, key: op.key, row: op.row! })
          : this.wal.append({ txn: txn.id, op: "delete", table: op.table, key: op.key });
      records.push({ lsn, table: op.table, key: op.key, kind: op.kind, row: op.row });
    }
    this.wal.append({ txn: txn.id, op: "commit" });
    this.wal.flush();

    for (const op of txn.writes.values()) this.applyOp(op);

    this.locks.release(txn.id);
    this.txns.end(txn);

    for (const cb of this.subscribers) cb(records);
  }

  private doRollback(txn: Transaction): void {
    this.locks.release(txn.id);
    this.txns.end(txn);
  }

  // A staged put counts as an insert (for the PK guard) when there was no
  // committed row under that key when the transaction started touching it.
  private wasInsert(txn: Transaction, op: WriteOp): boolean {
    return !this.mustTable(op.table).get(op.key);
  }

  private applyOp(op: WriteOp): void {
    const table = this.mustTable(op.table);
    const old = table.get(op.key);
    for (const idx of this.indexesOf(op.table)) {
      if (old) removeFromIndex(idx.tree, old[idx.schema.column], op.key);
    }
    if (op.kind === "delete") {
      table.remove(op.key);
    } else {
      table.put(op.row!);
      for (const idx of this.indexesOf(op.table)) {
        addToIndex(idx.tree, op.row![idx.schema.column], op.key);
      }
    }
  }

  // --- recovery ---

  private recover(): void {
    for (const record of Wal.committedRecords(join(this.dir, "wal.log"))) {
      this.applyRecord(record);
    }
    // Rebuild rowid counters from whatever is on disk so ids never collide,
    // even if a crash happened before the catalog was persisted.
    for (const schema of this.catalog.tables) {
      if (schema.primaryKey !== "_rowid") continue;
      let max = 0;
      for (const row of this.mustTable(schema.name).scan()) {
        max = Math.max(max, Number(row._rowid));
      }
      this.rowIds.set(schema.name, max + 1);
    }
  }

  private applyRecord(record: WalRecord): void {
    if (record.op === "put") this.applyOp({ table: record.table, key: record.key, kind: "put", row: record.row });
    else if (record.op === "delete") this.applyOp({ table: record.table, key: record.key, kind: "delete" });
  }

  // --- helpers ---

  private openTable(schema: TableSchema): void {
    const table = Table.open(schema, join(this.dir, `${schema.name}.tbl`));
    this.tables.set(schema.name, table);
    if (schema.primaryKey === "_rowid" && !this.rowIds.has(schema.name)) this.rowIds.set(schema.name, 1);
  }

  private openIndex(schema: IndexSchema): void {
    const table = this.mustTable(schema.table);
    const col = table.schema.columns.find((c) => c.name === schema.column)!;
    const keyType = col.type === "TEXT" ? "text" : "int";
    const pager = Pager.open(join(this.dir, `${schema.name}.idx`), keyType);
    this.indexes.set(schema.name, { schema, tree: new BTree(pager), pager });
  }

  private indexesOf(tableName: string): IndexHandle[] {
    return [...this.indexes.values()].filter((i) => i.schema.table === tableName);
  }

  private indexFor(tableName: string, column: string): IndexHandle | undefined {
    return this.indexesOf(tableName).find((i) => i.schema.column === column);
  }

  private indexLookup(tableName: string, column: string, value: Value): Value[] {
    const handle = this.indexFor(tableName, column);
    if (!handle) return [];
    return (handle.tree.get(value) as Value[] | undefined) ?? [];
  }

  private nextRowId(tableName: string): number {
    const id = this.rowIds.get(tableName) ?? 1;
    this.rowIds.set(tableName, id + 1);
    return id;
  }

  private project(schema: TableSchema, row: Row, columns: "*" | string[]): Row {
    const names = columns === "*" ? schema.columns.map((c) => c.name) : columns;
    const out: Row = {};
    for (const name of names) {
      if (!(name in row)) throw new SqlError(`unknown column ${name}`);
      out[name] = row[name];
    }
    return out;
  }

  private mustTable(name: string): Table {
    const t = this.tables.get(name);
    if (!t) throw new SqlError(`no such table: ${name}`);
    return t;
  }

  private saveCatalog(): void {
    writeFileSync(join(this.dir, "catalog.json"), JSON.stringify(this.catalog, null, 2));
  }
}

function loadCatalog(dir: string): Catalog {
  const path = join(dir, "catalog.json");
  if (!existsSync(path)) return { tables: [], indexes: [] };
  return JSON.parse(readFileSync(path, "utf8")) as Catalog;
}

function coerce(type: TableSchema["columns"][number]["type"], value: Value, column: string): Value {
  if (type === "INTEGER") {
    if (typeof value !== "number") throw new SqlError(`column ${column} expects INTEGER`);
    return value;
  }
  if (typeof value !== "string") throw new SqlError(`column ${column} expects TEXT`);
  return value;
}

function addToIndex(tree: BTree, colValue: Value, pk: Value): void {
  const list = (tree.get(colValue) as Value[] | undefined) ?? [];
  if (!list.includes(pk)) list.push(pk);
  tree.insert(colValue as Key, list);
}

function removeFromIndex(tree: BTree, colValue: Value, pk: Value): void {
  const list = (tree.get(colValue) as Value[] | undefined) ?? [];
  const next = list.filter((p) => p !== pk);
  if (next.length === 0) tree.delete(colValue as Key);
  else tree.insert(colValue as Key, next);
}
