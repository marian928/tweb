import { resolve } from "node:path";

const positiveInt = (value, fallback) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export function loadConfig(env = process.env) {
  return Object.freeze({
    port: positiveInt(env.PORT, 3000),
    storage: env.SQLITE_STORAGE ?? resolve("data/app.sqlite"),
    uploadsDir: env.UPLOADS_DIR ?? resolve("data/uploads"),
    maxUploadBytes: positiveInt(env.MAX_UPLOAD_BYTES, 50 * 1024 * 1024),
    tokenTtlMs: positiveInt(env.TOKEN_TTL_MS, 60 * 60 * 1000),
    runWorkerInProcess: env.RUN_WORKER !== "false",
    worker: Object.freeze({
      concurrency: positiveInt(env.WORKER_CONCURRENCY, 2),
      chunkSize: positiveInt(env.WORKER_CHUNK_SIZE, 1000),
      leaseMs: positiveInt(env.WORKER_LEASE_MS, 15000),
      pollMs: positiveInt(env.WORKER_POLL_MS, 250),
      maxAttempts: positiveInt(env.WORKER_MAX_ATTEMPTS, 3),
    }),
  });
}
