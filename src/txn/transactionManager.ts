import { Row, Value } from "../types.js";

export interface WriteOp {
  table: string;
  key: Value;
  kind: "put" | "delete";
  row?: Row; // present for "put"
}

// A transaction's uncommitted work. Writes are buffered here in memory and only
// touch the tables at commit time, which is what makes ROLLBACK trivial (just
// throw the buffer away) and keeps other transactions from seeing dirty data.
export class Transaction {
  readonly writes = new Map<string, WriteOp>();
  active = true;

  constructor(readonly id: number) {}

  static key(table: string, key: Value): string {
    return `${table}:${key}`;
  }

  stage(op: WriteOp): void {
    this.writes.set(Transaction.key(op.table, op.key), op);
  }

  // Read-your-own-writes: returns the buffered op for this key if any.
  pending(table: string, key: Value): WriteOp | undefined {
    return this.writes.get(Transaction.key(table, key));
  }
}

// Hands out transaction ids and tracks which transactions are live. The heavy
// lifting (locks, WAL, applying to tables) lives in the engine; this just owns
// lifecycle so ids never collide.
export class TransactionManager {
  private nextId = 1;
  private live = new Map<number, Transaction>();

  begin(): Transaction {
    const txn = new Transaction(this.nextId++);
    this.live.set(txn.id, txn);
    return txn;
  }

  end(txn: Transaction): void {
    txn.active = false;
    this.live.delete(txn.id);
  }
}
