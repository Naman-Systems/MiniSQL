import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";

import { Row, Value } from "../types.js";

// Every committed change is described by one of these records. The log is the
// source of truth for durability: on commit we append the transaction's records
// plus a commit marker and fsync before returning. If the process dies right
// after, recovery replays committed transactions from here.
export type WalRecord =
  | { lsn: number; txn: number; op: "begin" }
  | { lsn: number; txn: number; op: "put"; table: string; key: Value; row: Row }
  | { lsn: number; txn: number; op: "delete"; table: string; key: Value }
  | { lsn: number; txn: number; op: "commit" };

// Omit over a union keeps only the shared keys unless it's distributed first.
type WalInput = WalRecord extends infer R ? (R extends WalRecord ? Omit<R, "lsn"> : never) : never;

// Append-only write-ahead log, one JSON record per line. fsync only happens on
// commit — that is the single point where we pay for durability.
export class Wal {
  private fd: number;
  private nextLsn: number;

  constructor(private path: string) {
    this.fd = openSync(path, "a");
    this.nextLsn = Wal.read(path).length;
  }

  append(record: WalInput): number {
    const lsn = this.nextLsn++;
    const line = JSON.stringify({ ...record, lsn }) + "\n";
    writeSync(this.fd, line);
    return lsn;
  }

  // Force everything written so far to disk. Called on COMMIT, before the
  // matching pages are written.
  flush(): void {
    fsyncSync(this.fd);
  }

  close(): void {
    closeSync(this.fd);
  }

  static read(path: string): WalRecord[] {
    if (!existsSync(path)) return [];
    const text = readFileSync(path, "utf8");
    return text
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as WalRecord);
  }

  // Replay committed transactions in order. Records belonging to transactions
  // that never committed (a crash mid-transaction) are skipped, giving us
  // atomicity across restarts for free.
  static committedRecords(path: string): WalRecord[] {
    const all = Wal.read(path);
    const committed = new Set<number>();
    for (const r of all) if (r.op === "commit") committed.add(r.txn);
    return all.filter((r) => committed.has(r.txn) && r.op !== "begin" && r.op !== "commit");
  }
}
