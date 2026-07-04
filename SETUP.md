# Setup

Everything you need to get MiniSQL running locally, run the demos, and build a
production bundle.

## Requirements

- **Node.js ≥ 20** (uses ES modules, `structuredClone`, `node:` imports)
- **npm** (ships with Node)

Check your version:

```bash
node -v   # should print v20.x or newer
```

No database server, Docker, or external service is needed — MiniSQL *is* the
database, and it stores everything in a local directory you choose.

## Install

```bash
git clone git@github.com:NamanBharsakale/MiniSQL.git
cd MiniSQL
npm install
```

## Run the tests

```bash
npm test          # 19 tests, runs in a couple of seconds
npm run test:watch
```

## Use the database (REPL)

Point the CLI at a directory; it's created on first use and reused after.

```bash
npm run cli -- ./data
```

```sql
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO users VALUES (1, 'ada');
SELECT * FROM users;
.exit
```

Restart with the same directory and your data is still there.

## Replication demos

Scripted end-to-end failover (self-contained, uses temp dirs):

```bash
npm run failover
```

Or run a live master + replica in two terminals:

```bash
# terminal 1 — master streaming on port 6000
npm run master -- ./data/master 6000

# terminal 2 — read-only replica following the master
npm run replica -- ./data/replica 127.0.0.1 6000

# terminal 3 — write to the master and watch the replica catch up
npm run cli -- ./data/master
```

## Production build

Compile TypeScript to plain JavaScript in `dist/`:

```bash
npm run build
node dist/cli.js ./data      # run the compiled CLI
```

The package exposes a `minisql` bin (`dist/cli.js`), so after a build you can
also `npm link` and run `minisql ./data`.

## Common commands

| Command                         | What it does                                  |
|---------------------------------|-----------------------------------------------|
| `npm install`                   | Install dependencies                          |
| `npm test`                      | Run the full test suite once                  |
| `npm run cli -- <dir>`          | Open the SQL REPL on a database directory     |
| `npm run failover`              | Scripted replication + failover demo          |
| `npm run master -- <dir> <port>`| Start a streaming master node                 |
| `npm run replica -- <dir> <host> <port>` | Start a read-only replica            |
| `npm run build`                 | Compile to `dist/`                            |

## Troubleshooting

- **`Cannot find module` on `npm run cli`** — run `npm install` first.
- **Old data showing up** — each database is just a directory; delete it
  (`rm -rf ./data`) to start clean.
- **Port already in use** for the master — pass a different port as the last
  argument.
