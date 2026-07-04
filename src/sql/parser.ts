import { Token, tokenize } from "./lexer.js";
import {
  Condition,
  CreateIndexStmt,
  CreateTableStmt,
  DeleteStmt,
  InsertStmt,
  SelectStmt,
  Statement,
  UpdateStmt,
} from "./ast.js";
import { ColumnType, Value } from "../types.js";

// Recursive-descent parser for the SQL subset. One statement at a time, no
// joins, no expressions beyond `column = value` in WHERE. Anything outside the
// grammar throws with a readable message.
export function parse(sql: string): Statement {
  return new Parser(tokenize(sql)).parseStatement();
}

class Parser {
  private pos = 0;

  constructor(private tokens: Token[]) {}

  parseStatement(): Statement {
    const kw = this.expectKeyword();
    switch (kw) {
      case "create":
        return this.peekKeyword("index") ? this.parseCreateIndex() : this.parseCreateTable();
      case "insert":
        return this.parseInsert();
      case "select":
        return this.parseSelect();
      case "update":
        return this.parseUpdate();
      case "delete":
        return this.parseDelete();
      case "begin":
      case "commit":
      case "rollback":
        this.consumeSemicolon();
        return { type: kw };
      default:
        throw new Error(`unsupported statement: ${kw}`);
    }
  }

  private parseCreateTable(): CreateTableStmt {
    this.expectKeyword("table");
    const name = this.expectIdent();
    this.expectPunct("(");
    const columns: CreateTableStmt["columns"] = [];
    do {
      const colName = this.expectIdent();
      const type = this.expectType();
      let primaryKey = false;
      if (this.matchKeyword("primary")) {
        this.expectKeyword("key");
        primaryKey = true;
      }
      columns.push({ name: colName, type, primaryKey });
    } while (this.matchPunct(","));
    this.expectPunct(")");
    this.consumeSemicolon();
    return { type: "create_table", name, columns };
  }

  private parseCreateIndex(): CreateIndexStmt {
    this.expectKeyword("index");
    const name = this.expectIdent();
    this.expectKeyword("on");
    const table = this.expectIdent();
    this.expectPunct("(");
    const column = this.expectIdent();
    this.expectPunct(")");
    this.consumeSemicolon();
    return { type: "create_index", name, table, column };
  }

  private parseInsert(): InsertStmt {
    this.expectKeyword("into");
    const table = this.expectIdent();
    let columns: string[] | null = null;
    if (this.matchPunct("(")) {
      columns = [];
      do {
        columns.push(this.expectIdent());
      } while (this.matchPunct(","));
      this.expectPunct(")");
    }
    this.expectKeyword("values");
    this.expectPunct("(");
    const values: Value[] = [];
    do {
      values.push(this.expectValue());
    } while (this.matchPunct(","));
    this.expectPunct(")");
    this.consumeSemicolon();
    return { type: "insert", table, columns, values };
  }

  private parseSelect(): SelectStmt {
    let columns: "*" | string[];
    if (this.matchPunct("*")) {
      columns = "*";
    } else {
      const cols: string[] = [];
      do {
        cols.push(this.expectIdent());
      } while (this.matchPunct(","));
      columns = cols;
    }
    this.expectKeyword("from");
    const table = this.expectIdent();
    const where = this.parseOptionalWhere();
    this.consumeSemicolon();
    return { type: "select", table, columns, where };
  }

  private parseUpdate(): UpdateStmt {
    const table = this.expectIdent();
    this.expectKeyword("set");
    const column = this.expectIdent();
    this.expectPunct("=");
    const value = this.expectValue();
    const where = this.parseOptionalWhere();
    this.consumeSemicolon();
    return { type: "update", table, column, value, where };
  }

  private parseDelete(): DeleteStmt {
    this.expectKeyword("from");
    const table = this.expectIdent();
    const where = this.parseOptionalWhere();
    this.consumeSemicolon();
    return { type: "delete", table, where };
  }

  private parseOptionalWhere(): Condition | null {
    if (!this.matchKeyword("where")) return null;
    const column = this.expectIdent();
    this.expectPunct("=");
    const value = this.expectValue();
    return { column, value };
  }

  // --- token helpers ---

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private next(): Token {
    return this.tokens[this.pos++];
  }

  private peekKeyword(word: string): boolean {
    const t = this.peek();
    return t.type === "keyword" && t.value === word;
  }

  private matchKeyword(word: string): boolean {
    if (this.peekKeyword(word)) {
      this.pos++;
      return true;
    }
    return false;
  }

  private expectKeyword(word?: string): string {
    const t = this.next();
    if (t.type !== "keyword" || (word && t.value !== word)) {
      throw new Error(`expected keyword ${word ?? ""}, got '${t.value || t.type}'`);
    }
    return t.value;
  }

  private expectIdent(): string {
    const t = this.next();
    if (t.type !== "ident") throw new Error(`expected identifier, got '${t.value || t.type}'`);
    return t.value;
  }

  private expectType(): ColumnType {
    const t = this.next();
    if (t.type === "keyword" && t.value === "integer") return "INTEGER";
    if (t.type === "keyword" && t.value === "text") return "TEXT";
    throw new Error(`expected column type, got '${t.value || t.type}'`);
  }

  private expectValue(): Value {
    const t = this.next();
    if (t.type === "number") return Number(t.value);
    if (t.type === "string") return t.value;
    throw new Error(`expected value, got '${t.value || t.type}'`);
  }

  private matchPunct(p: string): boolean {
    const t = this.peek();
    if (t.type === "punct" && t.value === p) {
      this.pos++;
      return true;
    }
    return false;
  }

  private expectPunct(p: string): void {
    const t = this.next();
    if (t.type !== "punct" || t.value !== p) {
      throw new Error(`expected '${p}', got '${t.value || t.type}'`);
    }
  }

  private consumeSemicolon(): void {
    this.matchPunct(";");
    if (this.peek().type !== "eof") {
      throw new Error(`unexpected trailing input: '${this.peek().value}'`);
    }
  }
}
