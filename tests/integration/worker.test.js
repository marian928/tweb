import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { QueryTypes } from "sequelize";
import { SIMULATED_CRASH } from "../../src/worker/worker.js";
import { auth, buildCsv, createImportDirectly, getJson, jobOf, login, setup, upload } from "../helpers.js";

const crashAfter = (chunks) => {
  let seen = 0;
  return {
    afterChunk: () => {
      seen += 1;
      if (seen === chunks) {
        const error = new Error("simulated process death");
        error[SIMULATED_CRASH] = true;
        throw error;
      }
    },
  };
};

const countRows = async (db, importId) => {
  const [row] = await db.sequelize.query(
    `SELECT COUNT(*) AS total, COUNT(DISTINCT "rowNumber") AS distinctRows FROM sales_records WHERE "importId" = :importId`,
    { replacements: { importId }, type: QueryTypes.SELECT },
  );
  return row;
};

test("a worker processes an upload to completion with consistent counters", async (t) => {
  const { url, db, worker } = await setup(t);
  const token = await login(url, "ana");
  const { body } = await upload(url, token, buildCsv(1200, { seed: 11, invalidRatio: 0.05 }));
  const results = await worker().runUntilIdle();
  assert.deepEqual(results.map((result) => result.status), ["completed"]);

  const view = (await getJson(url, `/api/imports/${body.data.id}`, token)).body.data;
  assert.equal(view.job.status, "completed");
  assert.equal(view.job.totalRows, 1200);
  assert.equal(view.job.validRows + view.job.invalidRows, 1200);
  assert.equal(view.job.progress, 1);
  assert.ok(view.job.invalidRows > 0);
  const rows = await countRows(db, body.data.id);
  assert.equal(rows.total, view.job.validRows);
  const errors = await getJson(url, `/api/imports/${body.data.id}/errors?pageSize=200`, token);
  assert.equal(new Set(errors.body.data.map((error) => error.rowNumber)).size, view.job.invalidRows);
});

test("ASY: a worker killed mid-job is recovered after lease expiry without duplicate rows", async (t) => {
  const { url, db, worker, advance } = await setup(t);
  const token = await login(url, "ana");
  const { body } = await upload(url, token, buildCsv(2600, { seed: 5, invalidRatio: 0.01 }));

  const doomed = worker({ workerId: "doomed", hooks: crashAfter(2) });
  await assert.rejects(doomed.runOnce(), /simulated process death/);

  const interrupted = await jobOf(db, body.data.id);
  assert.equal(interrupted.status, "running");
  assert.equal(interrupted.processedRows, 1000);
  assert.equal(interrupted.leaseOwner, "doomed");
  const view = (await getJson(url, `/api/imports/${body.data.id}`, token)).body.data;
  assert.notEqual(view.job.status, "completed");
  assert.equal((await getJson(url, "/api/reports/summary?groupBy=region", token)).body.page.total, 0);

  const rescuer = worker({ workerId: "rescuer" });
  assert.equal(await rescuer.runOnce(), null, "lease still valid: nobody may steal the job");
  advance(10001);
  const [result] = await rescuer.runUntilIdle();
  assert.equal(result.status, "completed");

  const finished = await jobOf(db, body.data.id);
  assert.equal(finished.attempts, 2);
  assert.equal(finished.processedRows, 2600);
  assert.equal(finished.totalRows, 2600);
  const rows = await countRows(db, body.data.id);
  assert.equal(rows.total, finished.validRows);
  assert.equal(rows.distinctRows, rows.total);
  const [errorRows] = await db.sequelize.query(
    `SELECT COUNT(DISTINCT "rowNumber") AS n FROM row_errors WHERE "importId" = :id`,
    { replacements: { id: body.data.id }, type: QueryTypes.SELECT });
  assert.equal(errorRows.n, finished.invalidRows);
});

test("ASY: a stale worker cannot write after losing its lease (fencing)", async (t) => {
  const { db, dir, users, worker, advance, now } = await setup(t);
  const { jobId } = await createImportDirectly(db, dir, users.ana.id, buildCsv(1500, { seed: 9 }));
  let stolen = false;
  const slow = worker({
    workerId: "slow",
    hooks: {
      afterChunk: async () => {
        if (stolen) return;
        stolen = true;
        advance(10001);
        await db.sequelize.query(
          `UPDATE jobs SET "leaseOwner" = 'thief', "leaseExpiresAt" = :until WHERE "id" = :jobId`,
          { replacements: { jobId, until: now() + 60000 } });
      },
    },
  });
  const result = await slow.runOnce();
  assert.equal(result.status, "abandoned");
  const job = await db.Job.findByPk(jobId, { raw: true });
  assert.equal(job.processedRows, 500);
  assert.equal(job.leaseOwner, "thief");
});

test("ASY: repeated interruptions exhaust attempts and fail the job instead of looping", async (t) => {
  const { db, dir, users, worker, advance } = await setup(t, { maxAttempts: 2 });
  const { importId, jobId } = await createImportDirectly(db, dir, users.ana.id, buildCsv(1500, { seed: 3 }));
  await db.Job.update({ maxAttempts: 2 }, { where: { id: jobId } });
  for (const name of ["w1", "w2"]) {
    await assert.rejects(worker({ workerId: name, hooks: crashAfter(1) }).runOnce());
    advance(10001);
  }
  assert.equal(await worker().runOnce(), null);
  const job = await db.Job.findByPk(jobId, { raw: true });
  assert.equal(job.status, "failed");
  assert.equal(job.errorCode, "worker_lost");
  assert.equal((await countRows(db, importId)).total, 0);
});

test("unexpected processing errors release the job for a later attempt", async (t) => {
  const { db, dir, users, worker } = await setup(t);
  const { jobId } = await createImportDirectly(db, dir, users.ana.id, buildCsv(800, { seed: 4 }));
  let failOnce = true;
  const flaky = worker({ hooks: { afterChunk: () => { if (failOnce) { failOnce = false; throw new Error("disk hiccup"); } } } });
  const first = await flaky.runOnce();
  assert.equal(first.status, "released");
  const released = await db.Job.findByPk(jobId, { raw: true });
  assert.equal(released.status, "queued");
  assert.equal(released.processedRows, 500);
  assert.match(released.errorMessage, /disk hiccup/);
  const second = await flaky.runOnce();
  assert.equal(second.status, "completed");
  assert.equal((await db.Job.findByPk(jobId, { raw: true })).validRows, 800);
});

test("rows above the error budget fail the job, remove its data and keep per-row errors", async (t) => {
  const { url, db, worker } = await setup(t);
  const token = await login(url, "ana");
  const { body } = await upload(url, token, buildCsv(1000, { seed: 21, invalidRatio: 0.3 }));
  await worker().runUntilIdle();
  const view = (await getJson(url, `/api/imports/${body.data.id}`, token)).body.data;
  assert.equal(view.job.status, "failed");
  assert.equal(view.job.errorCode, "error_budget_exceeded");
  assert.notEqual(view.job.progress, 1);
  assert.equal((await countRows(db, body.data.id)).total, 0);
  const errors = await getJson(url, `/api/imports/${body.data.id}/errors?pageSize=5`, token);
  assert.equal(errors.body.page.total >= view.job.invalidRows, true);
  assert.equal((await getJson(url, "/api/records", token)).body.data.length, 0);
});

test("broken files fail deterministically: bad header, malformed CSV, header only, missing file", async (t) => {
  const { db, dir, users, worker } = await setup(t);
  const cases = [
    ["a,b\n1,2\n", "invalid_header"],
    ["date,region,category,product,quantity,unit_price\n2025-01-01,\"North,Books,P,1,1\n", "malformed_csv"],
    ["date,region,category,product,quantity,unit_price\n", "empty_file"],
    ["", "empty_file"],
  ];
  for (const [csv, code] of cases) {
    const { jobId } = await createImportDirectly(db, dir, users.ana.id, csv, code);
    await worker().runUntilIdle();
    const job = await db.Job.findByPk(jobId, { raw: true });
    assert.equal(job.status, "failed", code);
    assert.equal(job.errorCode, code);
  }
  const { jobId, storagePath } = await createImportDirectly(db, dir, users.ana.id, buildCsv(5), "gone");
  await rm(storagePath);
  await worker().runUntilIdle();
  assert.equal((await db.Job.findByPk(jobId, { raw: true })).errorCode, "file_missing");
});

test("an admin can requeue a failed job, which then completes from scratch", async (t) => {
  const { url, db, dir, users, worker } = await setup(t);
  const admin = await login(url, "admin");
  const { importId, jobId, storagePath } = await createImportDirectly(db, dir, users.ana.id, buildCsv(600, { seed: 8 }), "retry");
  await db.sequelize.query(`UPDATE jobs SET "status" = 'running', "leaseOwner" = 'x', "leaseExpiresAt" = 1 WHERE "id" = :jobId`, { replacements: { jobId } });
  await db.sequelize.query(`UPDATE jobs SET "status" = 'failed', "errorCode" = 'worker_lost' WHERE "id" = :jobId`, { replacements: { jobId } });
  const response = await fetch(`${url}/api/imports/${importId}/retry`, { method: "POST", headers: auth(admin) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.job.status, "queued");
  await worker().runUntilIdle();
  const job = await db.Job.findByPk(jobId, { raw: true });
  assert.equal(job.status, "completed");
  assert.equal(job.validRows, 600);
  assert.ok(storagePath);
});

const dbError = (pattern) => (error) => pattern.test(`${error.message} ${error.original?.message ?? ""}`);

test("the database itself refuses illegal job transitions and inconsistent completion", async (t) => {
  const { db, dir, users } = await setup(t);
  const { jobId } = await createImportDirectly(db, dir, users.ana.id, buildCsv(3));
  const update = (set) => db.sequelize.query(`UPDATE jobs SET ${set} WHERE "id" = :jobId`, { replacements: { jobId } });
  await assert.rejects(update(`"status" = 'completed'`), dbError(/invalid_job_transition/));
  await update(`"status" = 'running'`);
  await assert.rejects(update(`"status" = 'completed'`), dbError(/completed_job_counts_mismatch/));
  await update(`"status" = 'failed'`);
  await assert.rejects(update(`"status" = 'completed'`), dbError(/invalid_job_transition/));
  await assert.rejects(update(`"status" = 'bogus'`), dbError(/invalid_job_transition/));
  await assert.rejects(
    db.sequelize.query(`INSERT INTO jobs ("status","attempts","maxAttempts","processedRows","validRows","invalidRows","importId","createdAt","updatedAt") VALUES ('weird',0,3,0,0,0,999,'x','x')`),
    dbError(/invalid_job_status/));
});

test("five concurrent jobs all finish and stay isolated", async (t) => {
  const { url, db, worker } = await setup(t);
  const tokens = await Promise.all(["ana", "ben", "ana", "ben", "ana"].map((name) => login(url, name)));
  const uploads = await Promise.all(tokens.map((token, index) => upload(url, token, buildCsv(700 + index * 50, { seed: 100 + index }))));
  assert.deepEqual(uploads.map((item) => item.response.status), [202, 202, 202, 202, 202]);

  const workerOne = worker({ workerId: "one", concurrency: 2, pollMs: 10 });
  const workerTwo = worker({ workerId: "two", concurrency: 2, pollMs: 10 });
  workerOne.start();
  workerTwo.start();
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const pending = await db.Job.count({ where: { status: ["queued", "running"] } });
    if (pending === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await Promise.all([workerOne.stop(), workerTwo.stop()]);

  const jobs = await db.Job.findAll({ raw: true, order: [["id", "ASC"]] });
  assert.deepEqual(jobs.map((job) => job.status), Array(5).fill("completed"));
  const expectedRows = new Map(uploads.map((item, index) => [item.body.data.id, 700 + index * 50]));
  for (const job of jobs) {
    assert.equal(job.totalRows, expectedRows.get(job.importId));
    assert.equal((await countRows(db, job.importId)).total, job.validRows);
  }
});
