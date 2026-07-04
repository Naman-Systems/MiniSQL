import { IndexSchema, Row, TableSchema, Value } from "../types.js";

// One committed change, tagged with its log sequence number so the replica can
// apply records in order and skip anything it has already seen. This is exactly
// a WAL data record with the transaction framing stripped off.
export interface ReplRecord {
  lsn: number;
  table: string;
  key: Value;
  kind: "put" | "delete";
  row?: Row;
}

// Messages on the wire, one JSON object per line. The master sends a catalog
// message first so the replica can create matching tables, then a stream of
// record messages.
export type Message =
  | { kind: "catalog"; tables: TableSchema[]; indexes: IndexSchema[] }
  | { kind: "record"; record: ReplRecord };

export function encodeMessage(msg: Message): string {
  return JSON.stringify(msg) + "\n";
}

// Split a possibly-partial socket buffer into complete messages, returning the
// leftover tail for the next chunk.
export function decodeMessages(buffer: string): { messages: Message[]; rest: string } {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  const messages = parts.filter((p) => p.length > 0).map((p) => JSON.parse(p) as Message);
  return { messages, rest };
}
