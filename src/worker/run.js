import { loadConfig } from "../config.js";
import { createDatabase } from "../db/database.js";
import { createWorker } from "./worker.js";

const config = loadConfig();
const db = await createDatabase({ storage: config.storage });
const worker = createWorker(db, {
  concurrency: config.worker.concurrency,
  chunkSize: config.worker.chunkSize,
  leaseMs: config.worker.leaseMs,
  pollMs: config.worker.pollMs,
  chunkDelayMs: Number(process.env.WORKER_CHUNK_DELAY_MS ?? 0),
});

worker.start();
console.log(`Worker ${worker.workerId} started (concurrency ${config.worker.concurrency}, lease ${config.worker.leaseMs} ms)`);

const shutdown = async () => {
  await worker.stop();
  await db.close();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
