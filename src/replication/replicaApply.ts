import { Socket, connect } from "node:net";

import { Engine } from "../engine.js";
import { decodeMessages } from "./protocol.js";

// TCP client on the replica side. It connects to the master, recreates the
// catalog, and applies each streamed record in LSN order. Application is
// idempotent (see Engine.applyReplicated), so a reconnect that re-sends the
// backlog does no harm.
export class ReplicaApply {
  private socket: Socket | null = null;
  private buffer = "";

  constructor(
    private engine: Engine,
    private host: string,
    private port: number,
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.port, this.host, () => resolve());
      this.socket = socket;
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => this.onData(chunk));
      socket.on("error", reject);
    });
  }

  stop(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    const { messages, rest } = decodeMessages(this.buffer);
    this.buffer = rest;
    for (const msg of messages) {
      if (msg.kind === "catalog") {
        this.engine.applyCatalog({ tables: msg.tables, indexes: msg.indexes });
      } else {
        this.engine.applyReplicated(msg.record);
      }
    }
  }
}
