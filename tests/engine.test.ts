import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Engine, PrimaryKeyError } from "../src/engine.js";

describe("Engine — SQL subset", () => {
  let dir: string;
  let db: Engine;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "minisql-engine-"));
    db = Engine.open(dir);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs the full CRUD cycle end to end", async () => {
    await db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
    await db.exec("INSERT INTO users VALUES (1, 'ada')");
    await db.exec("INSERT INTO users VALUES (2, 'linus')");
    await db.exec("INSERT INTO users VALUES (3, 'grace')");

    let res = await db.exec("SELECT name FROM users WHERE id = 2");
    expect(res.rows).toEqual([{ name: "linus" }]);

    await db.exec("UPDATE users SET name = 'linus torvalds' WHERE id = 2");
    res = await db.exec("SELECT name FROM users WHERE id = 2");
    expect(res.rows).toEqual([{ name: "linus torvalds" }]);

    await db.exec("DELETE FROM users WHERE id = 1");
    res = await db.exec("SELECT * FROM users");
    expect(res.rows?.map((r) => r.id)).toEqual([2, 3]);
  });

  it("auto-assigns a rowid when no primary key is declared", async () => {
    await db.exec("CREATE TABLE logs (msg TEXT)");
    await db.exec("INSERT INTO logs VALUES ('one')");
    await db.exec("INSERT INTO logs VALUES ('two')");
    const res = await db.exec("SELECT * FROM logs");
    expect(res.rows).toEqual([{ msg: "one" }, { msg: "two" }]);
  });

  it("uses a secondary index for equality lookups", async () => {
    await db.exec("CREATE TABLE people (id INTEGER PRIMARY KEY, city TEXT)");
    await db.exec("INSERT INTO people VALUES (1, 'paris')");
    await db.exec("INSERT INTO people VALUES (2, 'london')");
    await db.exec("INSERT INTO people VALUES (3, 'paris')");
    await db.exec("CREATE INDEX idx_city ON people(city)");

    const res = await db.exec("SELECT id FROM people WHERE city = 'paris'");
    expect(res.rows?.map((r) => r.id).sort()).toEqual([1, 3]);
  });

  it("rejects a duplicate primary key without partial writes", async () => {
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await db.exec("INSERT INTO t VALUES (1, 'a')");
    await expect(db.exec("INSERT INTO t VALUES (1, 'b')")).rejects.toBeInstanceOf(PrimaryKeyError);
    const res = await db.exec("SELECT v FROM t WHERE id = 1");
    expect(res.rows).toEqual([{ v: "a" }]);
  });
});

describe("Engine — transactions", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "minisql-txn-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("rolls back uncommitted work", async () => {
    const db = Engine.open(dir);
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await db.exec("INSERT INTO t VALUES (1, 'keep')");
    await db.exec("BEGIN");
    await db.exec("INSERT INTO t VALUES (2, 'discard')");
    await db.exec("ROLLBACK");
    const res = await db.exec("SELECT * FROM t");
    expect(res.rows?.map((r) => r.id)).toEqual([1]);
    db.close();
  });

  it("reads its own uncommitted writes inside the transaction", async () => {
    const db = Engine.open(dir);
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await db.exec("BEGIN");
    await db.exec("INSERT INTO t VALUES (1, 'pending')");
    const res = await db.exec("SELECT v FROM t WHERE id = 1");
    expect(res.rows).toEqual([{ v: "pending" }]);
    await db.exec("ROLLBACK");
    db.close();
  });

  it("makes conflicting writers wait, then fail clearly — no silent lost update", async () => {
    const db = Engine.open(dir, 200);
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await db.exec("INSERT INTO t VALUES (1, 'start')");

    const a = db.begin();
    const b = db.begin();
    await db.runIn(a, "UPDATE t SET v = 'from-a' WHERE id = 1");

    // b wants the same row while a still holds the exclusive lock.
    await expect(db.runIn(b, "UPDATE t SET v = 'from-b' WHERE id = 1")).rejects.toThrow(/lock timeout/);
    db.rollback(b);
    await db.commit(a);

    const res = await db.exec("SELECT v FROM t WHERE id = 1");
    expect(res.rows).toEqual([{ v: "from-a" }]);
    db.close();
  });
});

describe("Engine — durability", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "minisql-durable-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps committed data after a simulated crash and restart", async () => {
    const db = Engine.open(dir);
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await db.exec("INSERT INTO t VALUES (1, 'durable')");
    // Simulate a crash: drop the handle without a clean shutdown flush.
    // (COMMIT already fsynced the WAL, so the data must survive.)

    const reopened = Engine.open(dir);
    const res = await reopened.exec("SELECT v FROM t WHERE id = 1");
    expect(res.rows).toEqual([{ v: "durable" }]);
    reopened.close();
  });

  it("does not resurrect rolled-back rows after restart", async () => {
    const db = Engine.open(dir);
    await db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await db.exec("BEGIN");
    await db.exec("INSERT INTO t VALUES (9, 'ghost')");
    await db.exec("ROLLBACK");

    const reopened = Engine.open(dir);
    const res = await reopened.exec("SELECT * FROM t");
    expect(res.rows).toEqual([]);
    reopened.close();
  });
});
