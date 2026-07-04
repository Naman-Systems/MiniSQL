import { closeSync, existsSync, fstatSync, openSync, readSync, writeSync } from "node:fs";

import { PAGE_SIZE, decodePage, encodePage } from "./page.js";

// Page 0 is always the meta page. It records where the b-tree root lives and
// what the next free page id is, so the file is self-describing on reopen.
export interface Meta {
  rootPageId: number;
  nextPageId: number;
  keyType: "int" | "text";
}

// The pager owns the file handle and hands out pages by id. It is deliberately
// dumb: it knows nothing about b-trees, only about reading and writing
// fixed-size pages at fixed offsets. A tiny in-memory cache avoids re-reading
// hot pages; everything is written through to the OS immediately.
export class Pager {
  private fd: number;
  private cache = new Map<number, Buffer>();

  private constructor(fd: number) {
    this.fd = fd;
  }

  static open(path: string, keyType: "int" | "text"): Pager {
    const fresh = !existsSync(path);
    // "r+" (or "w+" for a new file) so writeSync honours the byte offset.
    // Append modes ignore the position and would scramble page layout.
    const fd = openSync(path, fresh ? "w+" : "r+");
    const pager = new Pager(fd);
    if (fresh) {
      // Reserve page 0 for meta, put an empty leaf root on page 1.
      const meta: Meta = { rootPageId: 1, nextPageId: 2, keyType };
      pager.writePage(0, encodePage(meta));
      pager.writePage(1, encodePage({ type: "leaf", keys: [], values: [] }));
    }
    return pager;
  }

  readMeta(): Meta {
    return decodePage<Meta>(this.readPage(0));
  }

  writeMeta(meta: Meta): void {
    this.writePage(0, encodePage(meta));
  }

  readPage(pageId: number): Buffer {
    const cached = this.cache.get(pageId);
    if (cached) return cached;
    const buf = Buffer.alloc(PAGE_SIZE);
    readSync(this.fd, buf, 0, PAGE_SIZE, pageId * PAGE_SIZE);
    this.cache.set(pageId, buf);
    return buf;
  }

  writePage(pageId: number, page: Buffer): void {
    writeSync(this.fd, page, 0, PAGE_SIZE, pageId * PAGE_SIZE);
    this.cache.set(pageId, page);
  }

  // Grab the next unused page id, bumping the counter in the meta page.
  allocatePage(): number {
    const meta = this.readMeta();
    const id = meta.nextPageId;
    meta.nextPageId += 1;
    this.writeMeta(meta);
    return id;
  }

  pageCount(): number {
    return Math.floor(fstatSync(this.fd).size / PAGE_SIZE);
  }

  close(): void {
    closeSync(this.fd);
    this.cache.clear();
  }
}
