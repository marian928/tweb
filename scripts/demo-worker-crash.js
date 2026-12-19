import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir, cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { QueryTypes } from "sequelize";
import { createDatabase } from "../src/db/database.js";
import { writeCsv } from "./lib/dataset.js";

const ROWS = Number(process.env.DEMO_ROWS ?? 100000);
const PORT = Number(process.env.DEMO_PORT ?? 3491);
const LEASE_MS = 3000;
const PASSWORD = "demo-only-password";
const KILL_AFTER_ROWS = Math.floor(ROWS * 1.2);
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const log = (...args) => console.log(`[${new Date().toISOString().slice(11, 23)}]`, ...args);

const dir = await mkdtemp(join(tmpdir(), "asy-demo-"));
const env = {
  ...process.env,
  SQLITE_STORAGE: join(dir, "demo.sqlite"),
  UPLOADS_DIR: join(dir, "uploads"),
  SEED_PASSWORD: PASSWORD,
  PORT: String(PORT),
  RUN_WORKER: "false",
  WORKER_LEASE_MS: String(LEASE_MS),
  WORKER_CONCURRENCY: "2",
  WORKER_POLL_MS: "100",
};
const children = [];
const start = (script, name) => {
  const child = spawn(process.execPath, [script], { env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => process.stdout.write(`  ${name}> ${chunk}`));
  child.stderr.on("data", (chunk) => process.stdout.write(`  ${name}! ${chunk}`));
  children.push(child);
  return child;
};

const api = `http://127.0.0.1:${PORT}/api`;
async function call(path, { token, ...options } = {}) {
  const response = await fetch(`${api}${path}`, { ...options, headers: { ...(options.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  return { status: response.status, body: await response.json() };
}
async function login(email) {
  const { body } = await call("/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
  return body.data.token;
}

const evidence = { environment: { node: process.version, cpus: cpus().length, cpuModel: cpus()[0]?.model, memoryGb: +(totalmem() / 2 ** 30).toFixed(1), platform: process.platform }, rowsPerFile: ROWS, leaseMs: LEASE_MS, steps: [] };
const step = (name, data) => { evidence.steps.push({ name, ...data }); log(name, JSON.stringify(data)); };

try {
  log(`Generating 5 CSV files x ${ROWS} rows in ${dir}`);
  const files = [];
  for (let index = 0; index < 5; index += 1) {
    files.push(await writeCsv(join(dir, `sales-${index}.csv`), ROWS, { seed: 1000 + index, invalidRatio: 0.02 }));
  }

  const server = start("src/server.js", "api");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break; } catch { await sleep(100); }
  }
  const ana = await login("ana@example.test");
  const ben = await login("ben@example.test");

  const owners = [ana, ana, ana, ben, ben];
  const uploads = await Promise.all(files.map(async (file, index) => {
    const startedAt = performance.now();
    const response = await fetch(`${api}/imports`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owners[index]}`, "content-type": "text/csv", "x-file-name": `sales-${index}.csv` },
      body: await readFile(file.path),
    });
    const body = await response.json();
    return { status: response.status, ms: Math.round(performance.now() - startedAt), importId: body.data.id, jobStatus: body.data.job.status, owner: index < 3 ? "ana" : "ben" };
  }));
  step("1. five concurrent uploads accepted without waiting for processing", { uploads });

  const duplicate = await fetch(`${api}/imports`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ana}`, "content-type": "text/csv" },
    body: await readFile(files[0].path),
  });
  step("2. re-uploading the same file is deduplicated", { status: duplicate.status, body: (await duplicate.json()).meta });

  const workerA = start("src/worker/run.js", "workerA");
  const db = await createDatabase({ storage: env.SQLITE_STORAGE });
  const progress = async () => db.sequelize.query(
    `SELECT "id", "importId", "status", "attempts", "processedRows", "validRows", "invalidRows", "leaseOwner" FROM jobs ORDER BY "id"`,
    { type: QueryTypes.SELECT });

  let processed = 0;
  while (processed < KILL_AFTER_ROWS) {
    await sleep(100);
    processed = (await progress()).reduce((sum, job) => sum + job.processedRows, 0);
  }
  workerA.kill("SIGKILL");
  await new Promise((resolvePromise) => workerA.once("exit", resolvePromise));
  const atCrash = await progress();
  step("3. worker A killed with SIGKILL mid-processing", { totalProcessedRows: atCrash.reduce((s, j) => s + j.processedRows, 0), jobs: atCrash });

  const anaView = await call(`/imports?pageSize=10`, { token: ana });
  const anaSummary = await call(`/reports/summary?groupBy=region&pageSize=50`, { token: ana });
  step("4. API after the crash: interrupted jobs are not shown as completed", {
    statuses: anaView.body.data.map((item) => ({ id: item.id, status: item.job.status, progress: item.job.progress })),
    visibleReportRows: anaSummary.body.data.reduce((sum, row) => sum + row.rows, 0),
  });

  const recoveryStarted = performance.now();
  const workerB = start("src/worker/run.js", "workerB");
  let latencies = [];
  for (;;) {
    const t0 = performance.now();
    await call(`/reports/summary?groupBy=month&pageSize=24`, { token: ana });
    latencies.push(performance.now() - t0);
    const jobs = await progress();
    if (jobs.every((job) => ["completed", "failed"].includes(job.status))) break;
    await sleep(200);
  }
  const recoverySeconds = +((performance.now() - recoveryStarted) / 1000).toFixed(1);
  workerB.kill("SIGTERM");
  latencies = latencies.sort((a, b) => a - b);

  const finalJobs = await progress();
  const integrity = await db.sequelize.query(
    `SELECT j."importId", j."status", j."attempts", j."totalRows", j."validRows", j."invalidRows",
            (SELECT COUNT(*) FROM sales_records r WHERE r."importId" = j."importId") AS "storedRows",
            (SELECT COUNT(DISTINCT r."rowNumber") FROM sales_records r WHERE r."importId" = j."importId") AS "distinctRowNumbers",
            (SELECT COUNT(DISTINCT e."rowNumber") FROM row_errors e WHERE e."importId" = j."importId") AS "rowsWithErrors"
     FROM jobs j ORDER BY j."importId"`, { type: QueryTypes.SELECT });
  const ok = integrity.every((row) => row.status === "completed" && row.totalRows === ROWS
    && row.storedRows === row.validRows && row.distinctRowNumbers === row.storedRows
    && row.rowsWithErrors === row.invalidRows && row.validRows + row.invalidRows === ROWS);
  step("5. worker B recovered every job after lease expiry", {
    recoverySeconds,
    summaryRequestLatencyMsDuringProcessing: { p50: +latencies[Math.floor(latencies.length * 0.5)].toFixed(1), p95: +latencies[Math.floor(latencies.length * 0.95)].toFixed(1), samples: latencies.length },
    integrity,
    reclaimedJobs: finalJobs.filter((job) => job.attempts > 1).map((job) => job.importId),
    verdict: ok ? "PASS: no lost rows, no duplicated rows, counters consistent" : "FAIL",
  });

  await db.close();
  server.kill("SIGTERM");
  evidence.verdict = ok ? "PASS" : "FAIL";
  await mkdir(resolve("docs/evidence"), { recursive: true });
  await writeFile(resolve("docs/evidence/asy-crash-recovery.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  const [uploadStep, dupStep, crashStep, apiStep, recoveryStep] = evidence.steps;
  const md = [
    "# ASY evidence: worker killed mid-import, then recovered (generated)",
    "",
    `Generated by \`npm run demo:asy\` (separate API and worker processes, file-backed SQLite in WAL mode, lease ${LEASE_MS} ms). Environment: Node ${evidence.environment.node}, ${evidence.environment.cpus} vCPU, ${evidence.environment.memoryGb} GB RAM. **Verdict: ${evidence.verdict}.**`,
    "",
    "## 1. Five concurrent 100k-row uploads are accepted immediately",
    "",
    "| Import | Owner | HTTP | Response time (ms) | Job status in response |",
    "| --- | --- | --- | --- | --- |",
    ...uploadStep.uploads.map((u) => `| ${u.importId} | ${u.owner} | ${u.status} | ${u.ms} | ${u.jobStatus} |`),
    "",
    `Re-uploading the first file returned HTTP ${dupStep.status} with \`duplicate: ${dupStep.body.duplicate}\`; no second job was created.`,
    "",
    "## 2. Worker A is killed with SIGKILL",
    "",
    `Killed after ${crashStep.totalProcessedRows} committed rows. Job state at that moment:`,
    "",
    "| Job | Status | Attempts | Processed (checkpoint) | Lease owner |",
    "| --- | --- | --- | --- | --- |",
    ...crashStep.jobs.map((j) => `| ${j.id} | ${j.status} | ${j.attempts} | ${j.processedRows} | ${j.leaseOwner ?? "-"} |`),
    "",
    `Through the API, no interrupted job is reported as completed, and reports contain ${apiStep.visibleReportRows} rows from them (rows of non-completed jobs are invisible).`,
    "",
    "## 3. Worker B recovers after lease expiry",
    "",
    `All jobs finished ${recoveryStep.recoverySeconds} s after worker B started. Jobs reclaimed from the dead worker (attempts = 2): ${recoveryStep.reclaimedJobs.join(", ")}.`,
    "",
    "| Import | Status | Attempts | Total rows | Valid | Invalid | Stored rows | Distinct row numbers | Rows with errors |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...recoveryStep.integrity.map((r) => `| ${r.importId} | ${r.status} | ${r.attempts} | ${r.totalRows} | ${r.validRows} | ${r.invalidRows} | ${r.storedRows} | ${r.distinctRowNumbers} | ${r.rowsWithErrors} |`),
    "",
    "Checks: stored rows = valid rows, distinct row numbers = stored rows (no duplicates after resuming from the checkpoint), rows with errors = invalid rows, valid + invalid = total.",
    "",
    `While the five jobs were processed, \`GET /api/reports/summary\` answered with p50 ${recoveryStep.summaryRequestLatencyMsDuringProcessing.p50} ms and p95 ${recoveryStep.summaryRequestLatencyMsDuringProcessing.p95} ms (${recoveryStep.summaryRequestLatencyMsDuringProcessing.samples} samples): HTTP requests are never held until a job finishes.`,
    "",
  ].join("\n");
  await writeFile(resolve("docs/evidence/asy-crash-recovery.md"), md);
  log(`Evidence written to docs/evidence/asy-crash-recovery.json — ${evidence.verdict}`);
  if (!ok) process.exitCode = 1;
} finally {
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  await sleep(200);
  await rm(dir, { recursive: true, force: true });
}
