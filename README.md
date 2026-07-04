# MiniSQL

A small relational database engine written from scratch in TypeScript — no
embedded database, no ORM, no SQL parser library. It stores tables as B-tree
pages on disk, runs real ACID transactions backed by a write-ahead log, and
(optionally) streams changes to a read-only replica with a scripted failover
demo.

It's a learning/portfolio project. The point isn't to compete with SQLite — it's
to build the interesting parts of a database honestly and be able to explain
every layer.

```
        SQL text
           │
     ┌─────▼──────┐   lexer → parser → AST
     │   parser   │
     └─────┬──────┘
           │
     ┌─────▼──────┐   locks · WAL · commit/rollback · PK checks
     │   engine   │
     └─────┬──────┘
           │
     ┌─────▼──────┐   B-tree over fixed-size pages
     │  storage   │
     └─────┬──────┘
           │
        one file per table on disk
```

## Quick start

```bash
npm install
npm test          # 19 tests: B-tree, SQL, transactions, durability, replication
npm run cli -- ./data
```

Then type SQL at the prompt:

```sql
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO users VALUES (1, 'ada');
INSERT INTO users VALUES (2, 'grace');
SELECT * FROM users;
SELECT name FROM users WHERE id = 2;
.exit
```

Kill it, restart `npm run cli -- ./data`, and your rows are still there — that's
the WAL doing its job.

## SQL subset

Intentionally tiny. Types are `INTEGER` and `TEXT` only. No joins, no
subqueries, no query optimizer.

```sql
CREATE TABLE name (col TYPE [PRIMARY KEY], ...)
INSERT INTO name VALUES (...)
SELECT [cols | *] FROM name [WHERE col = value]
UPDATE name SET col = value WHERE col = value
DELETE FROM name WHERE col = value
CREATE INDEX idx_name ON table(col)
BEGIN / COMMIT / ROLLBACK
```

If a table has no `PRIMARY KEY`, rows get a hidden auto-incrementing rowid.

## How it works

### Storage: B-tree over fixed-size pages

Every table is one file made of fixed 4 KB pages. Page 0 is a meta record
(where the root lives, the next free page id); every other page holds one
B-tree node encoded as JSON. A node splits when its encoded form no longer fits
in a page — the real storage limit drives the split, not a made-up fan-out
number.

```
insert keeps overflowing a leaf until it can't fit in one page:

   [ 10 20 30 40 50 ... ]   ← too big for a 4 KB page
                │  split at the middle
                ▼
        ┌──── [ 30 ] ────┐        separator key 30 is copied up
        │                │
   [ 10 20 ]        [ 30 40 50 ]   two half-full leaves
```

Splits propagate: if the parent then overflows it splits too, and if the root
splits the tree grows one level taller. Reads and range scans walk the tree
in-order, so results always come back sorted by key. The same B-tree code backs
both table rows (keyed by primary key) and secondary indexes (keyed by the
indexed column, value = list of primary keys).

### Transactions: WAL, locks, ACID

Writes inside a transaction are buffered in memory and only touch the tables at
commit. That makes the four ACID properties fall out cleanly:

- **Durability** — a write-ahead log. On `COMMIT` we append the transaction's
  records plus a commit marker and `fsync` the log *before* touching any page.
  If the process dies right after, recovery replays committed transactions from
  the log.
- **Atomicity** — `ROLLBACK` just throws the in-memory buffer away. Uncommitted
  work never reached disk, so there's nothing to undo.
- **Isolation** — row-level shared/exclusive locks held until the transaction
  ends (strict two-phase locking). Conflicts are resolved by a timeout, not full
  deadlock detection: the loser fails with a clear error instead of silently
  losing an update.
- **Consistency** — `PRIMARY KEY` uniqueness is checked before commit; a
  violation rolls the whole transaction back with no partial write.

```
COMMIT flow — the log is always written before the pages:

  append records + commit marker ──► WAL file
                                      │  fsync   ◄── durability point
                                      ▼
  apply buffered changes  ──────────► table pages
                                      │
  release locks, notify replicas ────┘

crash before the fsync?  the transaction simply never happened.
crash after  the fsync?  recovery replays it from the WAL on next open.
```

### Recovery

On open, the engine reads the WAL, keeps only records belonging to transactions
that reached a commit marker, and replays them in order. Half-finished
transactions from a crash are skipped — that's atomicity across restarts, for
free.

## Replication + failover (phase 2)

An optional, one-way streaming replica. The master sends its catalog and a
backlog of committed records to any replica that connects over TCP, then streams
each new commit live. The replica applies records in log-sequence order, is
read-only (client writes are rejected), and can be promoted during failover.

Run the scripted demo:

```bash
npm run failover
```

It converges a replica, drops the link, lets the master take a few more writes,
then "kills" the master and promotes the replica — printing exactly what
survived and what was lost:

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

That data loss is the point, not a bug: asynchronous replication trades a
durability window for not blocking every commit on the replica. The demo makes
the trade-off visible instead of hiding it.

You can also run the two nodes live in separate terminals:

```bash
npm run master  -- ./data/master 6000
npm run replica -- ./data/replica 127.0.0.1 6000
npm run cli     -- ./data/master        # write here, watch the replica follow
```

## Project layout

```
src/
├── storage/    page.ts · pager.ts · btree.ts · table.ts   fixed-size pages, B-tree
├── sql/        lexer.ts · parser.ts · ast.ts              SQL text → AST
├── txn/        wal.ts · lockManager.ts · transactionManager.ts
├── replication/ masterStream.ts · replicaApply.ts · failover.ts (phase 2)
├── engine.ts   ties it together: SQL in, results out
└── cli.ts      REPL
tests/          B-tree, engine, transactions, durability, replication
```

## Testing

```bash
npm test            # run once
npm run test:watch  # watch mode
```

The suite covers the things that are easy to get subtly wrong: B-tree ordering
after many splits, reopening a tree from disk, read-your-own-writes,
rollback, a conflicting-writers timeout, crash-and-restart durability, and
replica convergence + the failover report.

## Deliberate limitations

Kept out on purpose to stay small and honest:

- No query optimizer or joins; `WHERE` is a single `col = value`.
- Deletes don't rebalance the B-tree (an occasionally under-full node is fine
  for a toy; scans stay correct).
- The WAL isn't checkpointed/truncated, so it grows over a database's lifetime.
- Isolation is lock-based with a timeout — no MVCC, no deadlock detection.
