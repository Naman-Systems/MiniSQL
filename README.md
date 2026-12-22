# MiniSQL

**A small relational database engine written from scratch in TypeScript.**
B-tree storage, write-ahead logging, ACID transactions and streaming replication, with no embedded database, ORM or SQL parser library.

This is a learning and portfolio project. It isn't trying to compete with SQLite. The goal is to build the interesting parts of a database honestly and be able to explain every layer.

## Highlights

- **Paged storage:** each table is a file of 4 KB pages organised as a B-tree
- **Hand-written SQL front end:** lexer → parser → AST
- **Transactions:** write-ahead log, strict two-phase row locking, crash recovery
- **Secondary indexes** built on the same B-tree code
- **Replication (optional):** a read-only replica over TCP, with a scripted failover that shows exactly what was lost

## Contents

[Quick start](#quick-start) · [SQL support](#sql-support) · [Architecture](#architecture) · [Storage](#storage) · [Transactions](#transactions-and-recovery) · [Replication](#replication-and-failover) · [Testing](#testing) · [Limitations](#deliberate-limitations)

## Quick start

```bash
npm install
npm test                # 19 tests
npm run cli -- ./data   # start the SQL prompt
```

```sql
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO users VALUES (1, 'ada');
INSERT INTO users VALUES (2, 'grace');
SELECT * FROM users;
SELECT name FROM users WHERE id = 2;
.exit
```

Restart `npm run cli -- ./data` and your rows are still there.

## SQL support

The subset is intentionally tiny. The only types are `INTEGER` and `TEXT`.

| Statement | Syntax |
|---|---|
| Create table | `CREATE TABLE name (col TYPE [PRIMARY KEY], ...)` |
| Create index | `CREATE INDEX idx_name ON table(col)` |
| Insert | `INSERT INTO name VALUES (...)` |
| Select | `SELECT [cols \| *] FROM name [WHERE col = value]` |
| Update | `UPDATE name SET col = value WHERE col = value` |
| Delete | `DELETE FROM name WHERE col = value` |
| Transactions | `BEGIN`, `COMMIT`, `ROLLBACK` |

Tables without a `PRIMARY KEY` get a hidden auto-incrementing rowid.

## Architecture

```mermaid
flowchart TD
    A[SQL text] --> B["Parser<br/>lexer → parser → AST"]
    B --> C["Engine<br/>locks · WAL · commit/rollback · PK checks"]
    C --> D["Storage<br/>B-tree over fixed-size pages"]
    D --> E[("One file per table")]
```

## Storage

Page 0 of each table file holds metadata (root location and next free page ID). Every other page holds one B-tree node, encoded as JSON.

A node splits when its encoded form no longer fits in a page, so the real storage limit drives fan-out rather than an arbitrary number.

```
   [ 10 20 30 40 50 ... ]        too big for one 4 KB page
                │  split at the middle
                ▼
        ┌──── [ 30 ] ────┐       separator key 30 is copied up
        │                │
   [ 10 20 ]        [ 30 40 50 ]
```

Splits propagate upward, and a root split makes the tree one level taller. In-order traversal means reads and range scans return results sorted by key.

The same code backs table rows (keyed by primary key) and secondary indexes (indexed value → list of primary keys).

## Transactions and recovery

Writes are buffered in memory and reach the tables only at commit.

| Property | How it's provided |
|---|---|
| **Atomicity** | `ROLLBACK` discards the buffer. Uncommitted work never reaches disk. |
| **Consistency** | `PRIMARY KEY` uniqueness is checked before commit. A violation rolls back the whole transaction. |
| **Isolation** | Row-level shared/exclusive locks held until the transaction ends (strict 2PL). A lock wait that times out fails with an error. |
| **Durability** | Records and a commit marker are appended to the WAL and `fsync`ed before any page is touched. |

```
COMMIT

  append records + commit marker ──► WAL file
                                      │  fsync   ◄── durability point
                                      ▼
  apply buffered changes  ──────────► table pages
                                      │
  release locks, notify replicas ◄────┘
```

On open, the engine reads the WAL and replays, in order, only the transactions that reached a commit marker. A crash before the `fsync` means the transaction may be treated as never having happened; a crash after it means the transaction is replayed.

## Replication and failover

An optional, one-way, **asynchronous** replica. The master sends its catalog and a backlog of committed records to each replica that connects over TCP, then streams new commits live. The replica applies records in log-sequence order, rejects client writes, and can be promoted during failover.

### Scripted demo

```bash
npm run failover
```

It syncs a replica, drops the link, takes more writes on the master, then "kills" the master and promotes the replica:

```
--- failover ---
master last committed LSN: 10
replica last applied LSN:  4

replicated (survived) — 2 record(s):
  lsn 1  accounts  {"id":1,"owner":"ada","balance":100}
  lsn 4  accounts  {"id":2,"owner":"grace","balance":250}

LOST (committed on master, never replicated) — 2 record(s):
  lsn 7  accounts  {"id":3,"owner":"linus","balance":500}
  lsn 10 accounts  {"id":1,"owner":"ada","balance":150}
```

The data loss is expected. Asynchronous replication accepts a loss window so commits don't block on the replica, and the demo makes that trade-off visible.

### Run it live

Use a separate terminal for each:

```bash
npm run master  -- ./data/master 6000
npm run replica -- ./data/replica 127.0.0.1 6000
npm run cli     -- ./data/master   # write here, watch the replica follow
```

## Project layout

```
src/
├── storage/       page.ts · pager.ts · btree.ts · table.ts
├── sql/           lexer.ts · parser.ts · ast.ts
├── txn/           wal.ts · lockManager.ts · transactionManager.ts
├── replication/   masterStream.ts · replicaApply.ts · failover.ts
├── engine.ts      ties it together: SQL in, results out
└── cli.ts         REPL
tests/             B-tree, engine, transactions, durability, replication
```

## Testing

```bash
npm test             # run once
npm run test:watch   # watch mode
```

The suite targets what is easy to get subtly wrong:

- B-tree ordering after many splits, and reopening a tree from disk
- Read-your-own-writes, rollback and conflicting-writer timeouts
- Durability across crash and restart
- Replica convergence and the failover report

## Deliberate limitations

- No joins, subqueries or query optimizer. `WHERE` is a single `col = value`.
- Deletes don't rebalance the B-tree. Under-full nodes are tolerated and scans stay correct.
- The WAL is never checkpointed or truncated, so it grows for the life of the database.
- Isolation is lock-based with timeouts: no MVCC and no deadlock detection.