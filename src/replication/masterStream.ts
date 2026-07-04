import { Server, Socket, createServer } from "node:net";

import { Engine } from "../engine.js";
import { Message, encodeMessage } from "./protocol.js";

// TCP server on the master side. When a replica connects it gets the catalog
// and a full backlog of committed records, then a live feed of every new
// commit. The master never reads from replicas — replication is one-way.
export class MasterStream {
  private server: Server;
  private clients = new Set<Socket>();

  constructor(
    private engine: Engine,
    private port: number,
  ) {
    this.server = createServer((socket) => this.onConnect(socket));
    // New commits fan out to every connected replica.
    this.engine.subscribe((records) => {
      for (const record of records) this.broadcast({ kind: "record", record });
    });
  }

  start(): Promise<number> {
    return new Promise((resolve) => {
      this.server.listen(this.port, () => {
        const addr = this.server.address();
        resolve(typeof addr === "object" && addr ? addr.port : this.port);
      });
    });
  }

  stop(): void {
    for (const c of this.clients) c.destroy();
    this.clients.clear();
    this.server.close();
  }

  private onConnect(socket: Socket): void {
    this.clients.add(socket);
    socket.on("close", () => this.clients.delete(socket));
    socket.on("error", () => this.clients.delete(socket));

    const snapshot = this.engine.catalogSnapshot();
    this.send(socket, { kind: "catalog", tables: snapshot.tables, indexes: snapshot.indexes });
    for (const record of this.engine.committedRecords()) {
      this.send(socket, { kind: "record", record });
    }
  }

  private broadcast(msg: Message): void {
    for (const socket of this.clients) this.send(socket, msg);
  }

  private send(socket: Socket, msg: Message): void {
    socket.write(encodeMessage(msg));
  }
}
