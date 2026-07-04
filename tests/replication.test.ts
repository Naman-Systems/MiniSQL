import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Engine } from "../src/engine.js";
import { MasterStream } from "../src/replication/masterStream.js";
import { ReplicaApply } from "../src/replication/replicaApply.js";
import { computeFailover } from "../src/replication/failover.js";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("replication", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "minisql-repl-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("converges a replica to the master's state over TCP", async () => {
    const master = Engine.open(join(root, "master"));
    const replica = Engine.open(join(root, "replica"));
    replica.markReplica();

    await master.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await master.exec("INSERT INTO t VALUES (1, 'a')");
    await master.exec("INSERT INTO t VALUES (2, 'b')");

    const stream = new MasterStream(master, 0);
    const port = await stream.start();
    const applier = new ReplicaApply(replica, "127.0.0.1", port);
    await applier.start();

    // Backlog catches up, then a live write streams through.
    await waitFor(() => replica.lastApplied() === master.committedRecords().slice(-1)[0].lsn);
    await master.exec("INSERT INTO t VALUES (3, 'c')");
    await waitFor(() => replica.lastApplied() === master.committedRecords().slice(-1)[0].lsn);

    const rows = (await replica.exec("SELECT * FROM t")).rows;
    expect(rows).toEqual([
      { id: 1, v: "a" },
      { id: 2, v: "b" },
      { id: 3, v: "c" },
    ]);

    applier.stop();
    stream.stop();
    master.close();
    replica.close();
  });

  it("rejects writes to a replica", async () => {
    const replica = Engine.open(join(root, "replica"));
    replica.markReplica();
    await replica.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    await expect(replica.exec("INSERT INTO t VALUES (1, 'x')")).rejects.toThrow(/read-only replica/);
    replica.close();
  });

  it("reports exactly which committed records were lost on failover", () => {
    const records = [
      { lsn: 1, table: "t", key: 1, kind: "put" as const, row: { id: 1 } },
      { lsn: 2, table: "t", key: 2, kind: "put" as const, row: { id: 2 } },
      { lsn: 5, table: "t", key: 3, kind: "put" as const, row: { id: 3 } },
      { lsn: 6, table: "t", key: 1, kind: "delete" as const },
    ];
    const report = computeFailover(records, 2);
    expect(report.replicated.map((r) => r.lsn)).toEqual([1, 2]);
    expect(report.lost.map((r) => r.lsn)).toEqual([5, 6]);
    expect(report.masterLsn).toBe(6);
    expect(report.replicaLsn).toBe(2);
  });
});
