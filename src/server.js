import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { createDatabase } from "./db/database.js";
import { seedUsers } from "./db/seed.js";
import { createApp } from "./http/app.js";
import { createWorker } from "./worker/worker.js";

export function listen(server, port = 0) {
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const db = await createDatabase({ storage: config.storage });
  if (process.env.SEED_PASSWORD) await seedUsers(db);

  const app = createApp(db, {
    uploadsDir: config.uploadsDir,
    maxUploadBytes: config.maxUploadBytes,
    tokenTtlMs: config.tokenTtlMs,
    maxAttempts: config.worker.maxAttempts,
    clientDir: resolve("client/dist"),
  });
  const server = createServer(app);
  const worker = config.runWorkerInProcess ? createWorker(db, config.worker) : null;

  try {
    console.log(`Reporting API: ${await listen(server, config.port)}`);
    if (worker) {
      worker.start();
      console.log(`In-process worker ${worker.workerId} started`);
    }
  } catch (error) {
    await db.close();
    throw error;
  }

  const shutdown = () => server.close(async () => {
    if (worker) await worker.stop();
    await db.close();
    process.exit(0);
  });
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
