import { ColumnType, Value } from "../types.js";

export interface Condition {
  column: string;
  value: Value;
}

export interface CreateTableStmt {
  type: "create_table";
  name: string;
  columns: Array<{ name: string; type: ColumnType; primaryKey: boolean }>;
}

export interface InsertStmt {
  type: "insert";
  table: string;
  columns: string[] | null;
  values: Value[];
}

export interface SelectStmt {
  type: "select";
  table: string;
  columns: "*" | string[];
  where: Condition | null;
}

export interface UpdateStmt {
  type: "update";
  table: string;
  column: string;
  value: Value;
  where: Condition | null;
}

export interface DeleteStmt {
  type: "delete";
  table: string;
  where: Condition | null;
}

export interface CreateIndexStmt {
  type: "create_index";
  name: string;
  table: string;
  column: string;
}

export interface TxnStmt {
  type: "begin" | "commit" | "rollback";
}

export type Statement =
  | CreateTableStmt
  | InsertStmt
  | SelectStmt
  | UpdateStmt
  | DeleteStmt
  | CreateIndexStmt
  | TxnStmt;
