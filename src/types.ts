export type ColumnType = "INTEGER" | "TEXT";

export type Value = number | string;

export type Row = Record<string, Value>;

export interface Column {
  name: string;
  type: ColumnType;
  primaryKey: boolean;
}

export interface TableSchema {
  name: string;
  columns: Column[];
  primaryKey: string; // column name; a synthetic "_rowid" if none was declared
}

export interface IndexSchema {
  name: string;
  table: string;
  column: string;
}
