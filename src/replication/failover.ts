import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Engine } from "../engine.js";
import { MasterStream } from "./masterStream.js";
import { ReplRecord } from "./protocol.js";
import { ReplicaApply } from "./replicaApply.js";

export interface FailoverReport {
  masterLsn: number;
  replicaLsn: number;
  replicated: ReplRecord[];
  lost: ReplRecord[];
}

// The heart of the failover story: given everything the master committed and
// how far the replica got, split it into what survived promotion and what was
// lost. Records past the replica's last applied LSN are gone — that is the
// asynchronous-replication trade-off, stated plainly rather than hidden.
export function computeFailover(masterRecords: ReplRecord[], replicaLsn: number): FailoverReport {
  const sorted = [...masterRecords].sort((a, b) => a.lsn - b.lsn);
  return {
    masterLsn: sorted.length ? sorted[sorted.length - 1].lsn : -1,
    replicaLsn,
    replicated: sorted.filter((r) => r.lsn <= replicaLsn),
    lost: sorted.filter((r) => r.lsn > replicaLsn),
  };
}

function describe(r: ReplRecord): string {
  const what = r.kind === "put" ? JSON.stringify(r.row) : `delete key ${r.key}`;
  return `  lsn ${r.lsn}  ${r.table}  ${what}`;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for replica to converge");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Scripted end-to-end demo. Master takes writes, a replica converges, then the
// link drops, the master takes a few more writes and "dies", and we promote the
// replica — reporting exactly what was and wasn't replicated.
async function runDemo(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "minisql-failover-"));
  const master = Engine.open(join(root, "master"));
  const replica = Engine.open(join(root, "replica"));
  replica.markReplica();

  await master.exec("CREATE TABLE accounts (id INTEGER PRIMARY KEY, owner TEXT, balance INTEGER)");
  await master.exec("INSERT INTO accounts VALUES (1, 'ada', 100)");
  await master.exec("INSERT INTO accounts VALUES (2, 'grace', 250)");

  const stream = new MasterStream(master, 0);
  const port = await stream.start();
  const applier = new ReplicaApply(replica, "127.0.0.1", port);
  await applier.start();

  await waitFor(() => replica.lastApplied() === master.committedRecords().slice(-1)[0].lsn);
  console.log("replica converged with master:");
  console.log((await replica.exec("SELECT * FROM accounts")).rows);

  // The replica falls behind / the link drops, then the master keeps working.
  applier.stop();
  await master.exec("INSERT INTO accounts VALUES (3, 'linus', 500)");
  await master.exec("UPDATE accounts SET balance = 150 WHERE id = 1");

  // Master goes down. Promote the replica and report the damage.
  stream.stop();
  const report = computeFailover(master.committedRecords(), replica.lastApplied());
  replica.promote();

  console.log(`\n--- failover ---`);
  console.log(`master last committed LSN: ${report.masterLsn}`);
  console.log(`replica last applied LSN:  ${report.replicaLsn}`);
  console.log(`\nreplicated (survived) — ${report.replicated.length} record(s):`);
  report.replicated.forEach((r) => console.log(describe(r)));
  console.log(`\nLOST (committed on master, never replicated) — ${report.lost.length} record(s):`);
  report.lost.forEach((r) => console.log(describe(r)));

  console.log(`\npromoted replica now serves (missing the lost writes):`);
  console.log((await replica.exec("SELECT * FROM accounts")).rows);

  master.close();
  replica.close();
  rmSync(root, { recursive: true, force: true });
}

const invokedDirectly = process.argv[1] && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  runDemo().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
