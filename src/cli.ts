import { createInterface } from "node:readline";

import { Engine, Result } from "./engine.js";
import { Row } from "./types.js";

// Minimal REPL. Point it at a database directory and type SQL. Each statement
// runs immediately; BEGIN/COMMIT/ROLLBACK group statements into a transaction.
//
//   npm run cli -- ./data
async function main(): Promise<void> {
  const dir = process.argv[2] ?? "./data";
  const engine = Engine.open(dir);
  console.log(`minisql — database at ${dir}`);
  console.log("type SQL statements, or .exit to quit\n");

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "minisql> " });
  rl.prompt();

  // `for await` processes one line fully before reading the next, so async
  // statement execution stays serialized even when input is piped in.
  for await (const line of rl) {
    const input = line.trim();
    if (input === ".exit" || input === ".quit") break;
    if (input !== "") {
      try {
        printResult(await engine.exec(input));
      } catch (err) {
        console.error(`error: ${(err as Error).message}`);
      }
    }
    rl.prompt();
  }

  engine.close();
}

function printResult(result: Result): void {
  if (result.rows) {
    printTable(result.rows);
    console.log(`(${result.rows.length} row${result.rows.length === 1 ? "" : "s"})`);
  } else if (result.message) {
    console.log(result.message);
  }
}

function printTable(rows: Row[]): void {
  if (rows.length === 0) return;
  const cols = Object.keys(rows[0]);
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
  const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  ");
  console.log(line(cols));
  console.log(line(widths.map((w) => "-".repeat(w))));
  for (const row of rows) console.log(line(cols.map((c) => String(row[c]))));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
