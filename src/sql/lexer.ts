// A tiny hand-written lexer for the SQL subset. It produces a flat token
// stream the parser walks. Keywords are case-insensitive; string literals use
// single quotes.

export type TokenType = "keyword" | "ident" | "number" | "string" | "punct" | "eof";

export interface Token {
  type: TokenType;
  value: string;
}

const KEYWORDS = new Set([
  "create",
  "table",
  "index",
  "on",
  "insert",
  "into",
  "values",
  "select",
  "from",
  "where",
  "update",
  "set",
  "delete",
  "primary",
  "key",
  "integer",
  "text",
  "begin",
  "commit",
  "rollback",
  "and",
]);

export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }

    if (ch === "'") {
      let j = i + 1;
      let str = "";
      while (j < input.length && input[j] !== "'") {
        str += input[j];
        j++;
      }
      if (j >= input.length) throw new Error("unterminated string literal");
      tokens.push({ type: "string", value: str });
      i = j + 1;
      continue;
    }

    if (isDigit(ch) || (ch === "-" && isDigit(input[i + 1]))) {
      let j = ch === "-" ? i + 1 : i;
      while (j < input.length && isDigit(input[j])) j++;
      tokens.push({ type: "number", value: input.slice(i, j) });
      i = j;
      continue;
    }

    if (isIdentStart(ch)) {
      let j = i;
      while (j < input.length && isIdentPart(input[j])) j++;
      const word = input.slice(i, j);
      const lower = word.toLowerCase();
      if (KEYWORDS.has(lower)) {
        tokens.push({ type: "keyword", value: lower });
      } else {
        tokens.push({ type: "ident", value: word });
      }
      i = j;
      continue;
    }

    if ("(),*=;".includes(ch)) {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }

    throw new Error(`unexpected character '${ch}' at position ${i}`);
  }

  tokens.push({ type: "eof", value: "" });
  return tokens;
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}
