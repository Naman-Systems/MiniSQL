import { Engine } from "../engine.js";
import { MasterStream } from "./masterStream.js";

// Run a master node that streams committed changes to any replica that
// connects. Point the REPL at the same directory to make writes.
//
//   npm run master -- ./data/master 6000
async function main(): Promise<void> {
  const dir = process.argv[2] ?? "./data/master";
  const port = Number(process.argv[3] ?? 6000);

  const engine = Engine.open(dir);
  const stream = new MasterStream(engine, port);
  const bound = await stream.start();
  console.log(`master streaming from ${dir} on port ${bound}`);
  console.log(`open another terminal: npm run cli -- ${dir}`);

  process.on("SIGINT", () => {
    stream.stop();
    engine.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
