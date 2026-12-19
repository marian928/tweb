import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../src/db/database.js";
import { seedUsers } from "../src/db/seed.js";
import { createApp } from "../src/http/app.js";
import { createWorker } from "../src/worker/worker.js";
import { listen } from "../src/server.js";
import { buildCsv } from "../scripts/lib/dataset.js";

export const PASSWORD = "test-password-only";
export const FAST_COST = Object.freeze({ N: 2 ** 10, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
export const silentLogger = { error() {}, warn() {}, log() {} };

export function createClock(start = Date.UTC(2026, 0, 1)) {
  const clock = { value: start };
  return { clock, now: () => clock.value, advance: (ms) => { clock.value += ms; } };
}

export async function setup(t, { maxUploadBytes, maxAttempts = 3, reportingIndexes = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "reporting-test-"));
  const db = await createDatabase({ storage: join(dir, "test.sqlite"), reportingIndexes });
  await seedUsers(db, { password: PASSWORD, cost: FAST_COST });
  const time = createClock();
  const uploadsDir = join(dir, "uploads");
  const app = createApp(db, { uploadsDir, maxUploadBytes, maxAttempts, now: time.now, logger: silentLogger });
  const server = createServer(app);
  const url = await listen(server);

  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const users = Object.fromEntries((await db.User.findAll({ raw: true })).map((user) => [user.email.split("@")[0], user]));
  const worker = (options = {}) => createWorker(db, { now: time.now, logger: silentLogger, chunkSize: 500, leaseMs: 10000, ...options });
  return { db, dir, url, uploadsDir, users, worker, ...time };
}

export async function login(url, name) {
  const response = await fetch(`${url}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: `${name}@example.test`, password: PASSWORD }),
  });
  if (response.status !== 201) throw new Error(`login failed for ${name}: ${response.status}`);
  return (await response.json()).data.token;
}

export const auth = (token, extra = {}) => ({ Authorization: `Bearer ${token}`, ...extra });

export async function upload(url, token, csv, { fileName = "sales.csv", contentType = "text/csv" } = {}) {
  const response = await fetch(`${url}/api/imports`, {
    method: "POST",
    headers: auth(token, { "content-type": contentType, "x-file-name": fileName }),
    body: csv,
  });
  return { response, body: await response.json() };
}

export async function getJson(url, path, token) {
  const response = await fetch(`${url}${path}`, { headers: auth(token) });
  return { status: response.status, body: await response.json() };
}

export async function createImportDirectly(db, dir, ownerId, csv, name = "direct") {
  const storagePath = join(dir, `${name}-${Math.random().toString(16).slice(2)}.csv`);
  await writeFile(storagePath, csv);
  const created = await db.Import.create({
    ownerId, fileName: `${name}.csv`, contentHash: `${name}-${storagePath}`.slice(0, 64), sizeBytes: csv.length,
    estimatedRows: Math.max(0, csv.split("\n").filter(Boolean).length - 1), storagePath,
  });
  const job = await db.Job.create({ importId: created.id });
  return { importId: created.id, jobId: job.id, storagePath };
}

export const jobOf = async (db, importId) => db.Job.findOne({ where: { importId }, raw: true });

export { buildCsv };
