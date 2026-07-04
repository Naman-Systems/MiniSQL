import { Engine } from "../engine.js";
import { ReplicaApply } from "./replicaApply.js";

// Run a read-only replica that connects to a master and applies its stream.
//
//   npm run replica -- ./data/replica 127.0.0.1 6000
async function main(): Promise<void> {
  const dir = process.argv[2] ?? "./data/replica";
  const host = process.argv[3] ?? "127.0.0.1";
  const port = Number(process.argv[4] ?? 6000);

  const engine = Engine.open(dir);
  engine.markReplica();
  const applier = new ReplicaApply(engine, host, port);
  await applier.start();
  console.log(`replica at ${dir} applying from ${host}:${port} (read-only)`);

  setInterval(() => console.log(`  last applied LSN: ${engine.lastApplied()}`), 2000);

  process.on("SIGINT", () => {
    applier.stop();
    engine.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
