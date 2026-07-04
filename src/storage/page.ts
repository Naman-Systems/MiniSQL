// Fixed-size pages are the unit of storage on disk. Every page is exactly
// PAGE_SIZE bytes. The first 4 bytes hold the length of the payload, the rest
// is a UTF-8 JSON blob describing whatever lives on the page (a b-tree node or
// the file's meta record). JSON keeps the format easy to read and debug; the
// only real constraint is that a node's encoded form has to fit in one page,
// which is exactly what forces b-tree splits.

export const PAGE_SIZE = 4096;
const HEADER_SIZE = 4;
export const MAX_PAYLOAD = PAGE_SIZE - HEADER_SIZE;

export function encodePage(value: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(value), "utf8");
  if (json.length > MAX_PAYLOAD) {
    throw new Error(`page payload of ${json.length} bytes exceeds ${MAX_PAYLOAD}`);
  }
  const page = Buffer.alloc(PAGE_SIZE);
  page.writeUInt32LE(json.length, 0);
  json.copy(page, HEADER_SIZE);
  return page;
}

export function decodePage<T>(page: Buffer): T {
  const length = page.readUInt32LE(0);
  const json = page.toString("utf8", HEADER_SIZE, HEADER_SIZE + length);
  return JSON.parse(json) as T;
}

// How large would this value be once encoded? Used to decide when a node has
// grown too big for its page and needs to split.
export function encodedSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
