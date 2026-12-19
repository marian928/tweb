import test from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { auth, buildCsv, getJson, login, setup, upload } from "../helpers.js";

test("upload answers 202 immediately with a queued job and a Location", async (t) => {
  const { url, db } = await setup(t);
  const token = await login(url, "ana");
  const { response, body } = await upload(url, token, buildCsv(50), { fileName: "../../etc/passwd.csv" });
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("location"), `/api/imports/${body.data.id}`);
  assert.equal(body.meta.duplicate, false);
  assert.equal(body.data.job.status, "queued");
  assert.equal(body.data.estimatedRows, 50);
  assert.equal(body.data.fileName.includes("/"), false);
  assert.equal("storagePath" in body.data, false);
  assert.equal(await db.Job.count(), 1);
});

test("the same file is never imported twice for the same owner, even concurrently", async (t) => {
  const { url, db, uploadsDir } = await setup(t);
  const ana = await login(url, "ana");
  const ben = await login(url, "ben");
  const csv = buildCsv(200, { seed: 7 });

  const results = await Promise.all(Array.from({ length: 10 }, () => upload(url, ana, csv)));
  const statuses = results.map((result) => result.response.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200, 200, 202]);
  assert.equal(new Set(results.map((result) => result.body.data.id)).size, 1);
  assert.equal(await db.Import.count(), 1);
  assert.equal(await db.Job.count(), 1);

  const again = await upload(url, ana, csv);
  assert.equal(again.response.status, 200);
  assert.equal(again.body.meta.duplicate, true);

  const otherOwner = await upload(url, ben, csv);
  assert.equal(otherOwner.response.status, 202);
  assert.equal(await db.Import.count(), 2);
  assert.deepEqual(await readdir(join(uploadsDir, "tmp")), []);
});

test("upload validation rejects wrong media type, empty files, bad headers and oversize bodies", async (t) => {
  const { url, db } = await setup(t, { maxUploadBytes: 2000 });
  const token = await login(url, "ana");
  const cases = [
    [{ csv: buildCsv(5), contentType: "application/json" }, 415, "unsupported_media_type"],
    [{ csv: "", contentType: "text/csv" }, 400, "empty_upload"],
    [{ csv: "a,b,c\n1,2,3\n", contentType: "text/csv" }, 400, "invalid_csv_header"],
    [{ csv: buildCsv(200), contentType: "text/csv" }, 413, "payload_too_large"],
  ];
  for (const [input, status, code] of cases) {
    const { response, body } = await upload(url, token, input.csv, { contentType: input.contentType });
    assert.equal(response.status, status, code);
    assert.equal(body.error.code, code);
  }
  assert.equal(await db.Import.count(), 0);
});

test("imports are private to their owner; admins can see and filter all", async (t) => {
  const { url, users } = await setup(t);
  const ana = await login(url, "ana");
  const ben = await login(url, "ben");
  const admin = await login(url, "admin");
  const first = await upload(url, ana, buildCsv(10, { seed: 1 }), { fileName: "b.csv" });
  await upload(url, ana, buildCsv(10, { seed: 2 }), { fileName: "a.csv" });
  await upload(url, ben, buildCsv(10, { seed: 3 }), { fileName: "c.csv" });
  const id = first.body.data.id;

  assert.equal((await getJson(url, `/api/imports/${id}`, ben)).status, 404);
  assert.equal((await getJson(url, `/api/imports/${id}/errors`, ben)).status, 404);
  assert.equal((await getJson(url, `/api/imports/${id}`, admin)).status, 200);

  const own = await getJson(url, "/api/imports?sort=fileName&pageSize=1&page=2", ana);
  assert.equal(own.body.page.total, 2);
  assert.equal(own.body.data[0].fileName, "b.csv");

  assert.equal((await getJson(url, `/api/imports?ownerId=${users.ben.id}`, ana)).status, 403);
  const all = await getJson(url, "/api/imports", admin);
  assert.equal(all.body.page.total, 3);
  const bens = await getJson(url, `/api/imports?ownerId=${users.ben.id}&status=queued`, admin);
  assert.deepEqual(bens.body.data.map((item) => item.fileName), ["c.csv"]);

  assert.equal((await getJson(url, "/api/imports?status=done", ana)).status, 400);
  assert.equal((await getJson(url, "/api/imports?pageSize=101", ana)).status, 400);
});

test("owners cancel only queued jobs; retry is admin-only and only for failed jobs", async (t) => {
  const { url } = await setup(t);
  const ana = await login(url, "ana");
  const ben = await login(url, "ben");
  const admin = await login(url, "admin");
  const { body } = await upload(url, ana, buildCsv(10));
  const id = body.data.id;
  const action = (name, token) => fetch(`${url}/api/imports/${id}/${name}`, { method: "POST", headers: auth(token) });

  assert.equal((await action("cancel", ben)).status, 404);
  assert.equal((await action("retry", ana)).status, 403);
  const cancelled = await action("cancel", ana);
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).data.job.status, "cancelled");
  const again = await action("cancel", ana);
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error.code, "invalid_job_transition");
  assert.equal((await action("retry", admin)).status, 409);
});
