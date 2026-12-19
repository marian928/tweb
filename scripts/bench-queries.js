import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir, cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { QueryTypes } from "sequelize";
import { createDatabase } from "../src/db/database.js";
import { applyReportingIndexes, dropReportingIndexes, REPORTING_INDEXES } from "../src/db/indexes.js";
import { seedUsers } from "../src/db/seed.js";
import { createWorker } from "../src/worker/worker.js";
import { buildRecordsQuery, buildSummaryQuery, encodeCursor } from "../src/services/reports.js";
import { writeCsv } from "./lib/dataset.js";

const MAIN_ROWS = Number(process.env.BENCH_ROWS ?? 100000);
const OTHER_ROWS = Math.floor(MAIN_ROWS / 4);
const RUNS = Number(process.env.BENCH_RUNS ?? 15);
const WARMUP = 3;

const NAIVE_INDEXES = Object.freeze([
  { name: "naive_owner_date", sql: `CREATE INDEX IF NOT EXISTS naive_owner_date ON sales_records ("ownerId", "saleDate", "id")` },
  { name: "naive_owner_region_date", sql: `CREATE INDEX IF NOT EXISTS naive_owner_region_date ON sales_records ("ownerId", "region", "saleDate")` },
  { name: "naive_owner_category_date", sql: `CREATE INDEX IF NOT EXISTS naive_owner_category_date ON sales_records ("ownerId", "category", "saleDate")` },
  { name: "naive_date", sql: `CREATE INDEX IF NOT EXISTS naive_date ON sales_records ("saleDate", "id")` },
]);
const INGEST_ROWS = Math.floor(MAIN_ROWS / 5);

async function ingest(db, ownerId, path, label) {
  const created = await db.Import.create({ ownerId, fileName: `${label}.csv`, contentHash: label, sizeBytes: 1, estimatedRows: INGEST_ROWS, storagePath: path });
  await db.Job.create({ importId: created.id });
  const started = performance.now();
  await createWorker(db, { chunkSize: 1000, logger: quiet }).runUntilIdle();
  const seconds = (performance.now() - started) / 1000;
  return { rows: INGEST_ROWS, seconds: +seconds.toFixed(2), rowsPerSecond: Math.round(INGEST_ROWS / seconds) };
}

const dir = await mkdtemp(join(tmpdir(), "dbp-bench-"));
const quiet = { error() {}, warn() {}, log() {} };

async function timeQuery(db, sql, replacements) {
  for (let index = 0; index < WARMUP; index += 1) await db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
  const samples = [];
  let rows = 0;
  for (let index = 0; index < RUNS; index += 1) {
    const started = performance.now();
    const result = await db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
    samples.push(performance.now() - started);
    rows = result.length;
  }
  samples.sort((a, b) => a - b);
  return { medianMs: +samples[Math.floor(samples.length / 2)].toFixed(2), p95Ms: +samples[Math.floor(samples.length * 0.95)].toFixed(2), rows };
}

async function plan(db, sql, replacements) {
  const rows = await db.sequelize.query(`EXPLAIN QUERY PLAN ${sql}`, { replacements, type: QueryTypes.SELECT });
  return rows.map((row) => row.detail);
}

try {
  const db = await createDatabase({ storage: join(dir, "bench.sqlite"), reportingIndexes: false });
  await seedUsers(db, { password: "bench-only", cost: { N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024 } });
  const users = Object.fromEntries((await db.User.findAll({ raw: true })).map((user) => [user.email.split("@")[0], user]));

  const seedStarted = performance.now();
  for (const [owner, rows, seed] of [["ana", MAIN_ROWS, 7], ["ben", OTHER_ROWS, 8]]) {
    const file = await writeCsv(join(dir, `${owner}.csv`), rows, { seed, invalidRatio: 0 });
    const created = await db.Import.create({ ownerId: users[owner].id, fileName: `${owner}.csv`, contentHash: `${owner}-${seed}`, sizeBytes: 1, estimatedRows: rows, storagePath: file.path });
    await db.Job.create({ importId: created.id });
  }
  await createWorker(db, { chunkSize: 5000, logger: quiet }).runUntilIdle();
  const seedSeconds = +((performance.now() - seedStarted) / 1000).toFixed(1);
  const [{ total }] = await db.sequelize.query(`SELECT COUNT(*) AS total FROM sales_records`, { type: QueryTypes.SELECT });

  const ana = { id: users.ana.id, role: "user" };
  const admin = { id: users.admin.id, role: "admin" };
  const [middle] = await db.sequelize.query(
    `SELECT "id", "saleDate" FROM sales_records WHERE "ownerId" = :owner ORDER BY "saleDate", "id" LIMIT 1 OFFSET :offset`,
    { replacements: { owner: ana.id, offset: Math.floor(MAIN_ROWS / 2) }, type: QueryTypes.SELECT });
  const deepCursor = encodeCursor(middle);

  const scenarios = [
    { name: "Q1 records: newest page for one user", ...buildRecordsQuery(ana, { sort: "-saleDate", limit: 50 }) },
    { name: "Q2 records: region + 3-month range", ...buildRecordsQuery(ana, { sort: "saleDate", limit: 50, region: "North", dateFrom: "2025-01-01", dateTo: "2025-03-31" }) },
    { name: "Q3 records: deep page via keyset cursor (row ~50%)", ...buildRecordsQuery(ana, { sort: "saleDate", limit: 50, cursor: deepCursor }) },
    {
      name: "Q4 records: same deep page via OFFSET (rejected alternative)",
      sql: `SELECT r."id", r."saleDate", r."amountCents" FROM sales_records r JOIN jobs j ON j."importId" = r."importId" AND j."status" = 'completed'
            WHERE r."ownerId" = :ownerId ORDER BY r."saleDate", r."id" LIMIT 50 OFFSET :offset`,
      replacements: { ownerId: ana.id, offset: Math.floor(MAIN_ROWS / 2) },
    },
    { name: "Q5 summary: revenue by month, one user, 1 year", ...buildSummaryQuery(ana, { groupBy: "month", sort: "key", page: 1, pageSize: 50, dateFrom: "2025-01-01", dateTo: "2025-12-31" }) },
    { name: "Q6 summary: revenue by region, one category", ...buildSummaryQuery(ana, { groupBy: "region", sort: "-revenue", page: 1, pageSize: 50, category: "Books" }) },
    { name: "Q7 summary (admin): by category, all owners, 1 month", ...buildSummaryQuery(admin, { groupBy: "category", sort: "key", page: 1, pageSize: 50, dateFrom: "2025-06-01", dateTo: "2025-06-30" }) },
  ];

  const ingestFile = await writeCsv(join(dir, "ingest.csv"), INGEST_ROWS, { seed: 99, invalidRatio: 0 });
  const ingestFile2 = await writeCsv(join(dir, "ingest2.csv"), INGEST_ROWS, { seed: 98, invalidRatio: 0 });
  const ingestWithout = await ingest(db, users.ben.id, ingestFile.path, "ingest-no-index");

  const measure = async (scenario) => ({ plan: await plan(db, scenario.sql, scenario.replacements), ...(await timeQuery(db, scenario.sql, scenario.replacements)) });
  const results = scenarios.map((scenario) => ({ name: scenario.name }));
  for (const [index, scenario] of scenarios.entries()) results[index].none = await measure(scenario);

  await applyReportingIndexes(db.sequelize, NAIVE_INDEXES);
  for (const [index, scenario] of scenarios.entries()) results[index].naive = await measure(scenario);
  await dropReportingIndexes(db.sequelize, NAIVE_INDEXES);

  const indexStarted = performance.now();
  await applyReportingIndexes(db.sequelize);
  const indexSeconds = +((performance.now() - indexStarted) / 1000).toFixed(2);
  for (const [index, scenario] of scenarios.entries()) {
    results[index].final = await measure(scenario);
    results[index].speedupNaive = +(results[index].none.medianMs / results[index].naive.medianMs).toFixed(1);
    results[index].speedupFinal = +(results[index].none.medianMs / results[index].final.medianMs).toFixed(1);
    results[index].sameRowCount = results[index].none.rows === results[index].final.rows && results[index].naive.rows === results[index].final.rows;
  }
  const ingestWith = await ingest(db, users.ben.id, ingestFile2.path, "ingest-final-index");
  await db.close();

  const environment = { node: process.version, cpus: cpus().length, cpuModel: cpus()[0]?.model, memoryGb: +(totalmem() / 2 ** 30).toFixed(1), platform: process.platform, sqlite: "sqlite3 (node), WAL" };
  const evidence = {
    environment,
    dataset: { totalRowsWhenMeasured: total + INGEST_ROWS, mainUserRows: MAIN_ROWS, otherUserRows: OTHER_ROWS + INGEST_ROWS, seedSeconds, indexBuildSeconds: indexSeconds },
    runsPerQuery: RUNS,
    ingest: { withoutReportingIndexes: ingestWithout, withFinalIndexes: ingestWith },
    finalIndexes: REPORTING_INDEXES.map(({ name, purpose }) => ({ name, purpose })),
    results,
  };
  await mkdir(resolve("docs/evidence"), { recursive: true });
  await writeFile(resolve("docs/evidence/dbp-benchmark.json"), `${JSON.stringify(evidence, null, 2)}\n`);

  const cell = (stage) => `${stage.medianMs} (${stage.p95Ms})`;
  const md = [
    "# DBP benchmark: query plans and timings across three index stages (generated)",
    "",
    `Generated by \`npm run bench:dbp\`. Dataset when measured: ${evidence.dataset.totalRowsWhenMeasured} rows in \`sales_records\` (${MAIN_ROWS} for the main user, ${evidence.dataset.otherUserRows} for a second user), loaded through the real import worker. Each query: ${WARMUP} warm-up runs, then median and p95 of ${RUNS} runs. Times in ms.`,
    "",
    `Environment: Node ${environment.node}, ${environment.cpus} vCPU (${environment.cpuModel}), ${environment.memoryGb} GB RAM, ${environment.platform}. Absolute times are only comparable within this file (same machine, same run).`,
    "",
    "Stages: **none** = only primary keys and the uniqueness constraints; **naive** = four plain B-tree indexes on the filter columns; **final** = the covering indexes in `src/db/indexes.js`.",
    "",
    "| Query | Rows | none median (p95) | naive median (p95) | final median (p95) | naive speed-up | final speed-up |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...results.map((r) => `| ${r.name} | ${r.final.rows}${r.sameRowCount ? "" : " (MISMATCH)"} | ${cell(r.none)} | ${cell(r.naive)} | ${cell(r.final)} | ${r.speedupNaive}x | ${r.speedupFinal}x |`),
    "",
    `Index build + ANALYZE for the final set on this data: ${indexSeconds} s.`,
    "",
    "## Write cost of the final indexes",
    "",
    `Importing ${INGEST_ROWS} extra rows: ${ingestWithout.rowsPerSecond} rows/s without reporting indexes vs ${ingestWith.rowsPerSecond} rows/s with the final indexes (${ingestWithout.seconds} s vs ${ingestWith.seconds} s).`,
    "",
    "## Query plans",
    "",
    ...results.flatMap((r) => [
      `### ${r.name}`,
      "",
      ...["none", "naive", "final"].flatMap((stage) => [`${stage}:`, "```", ...r[stage].plan, "```"]),
      "",
    ]),
  ].join("\n");
  await writeFile(resolve("docs/evidence/dbp-benchmark.md"), md);
  console.log(`ingest rows/s: none=${ingestWithout.rowsPerSecond} final=${ingestWith.rowsPerSecond}`);
  console.table(results.map((r) => ({ query: r.name.slice(0, 44), rows: r.final.rows, none: r.none.medianMs, naive: r.naive.medianMs, final: r.final.medianMs, xNaive: r.speedupNaive, xFinal: r.speedupFinal })));
} finally {
  await rm(dir, { recursive: true, force: true });
}
