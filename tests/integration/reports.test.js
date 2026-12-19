import test from "node:test";
import assert from "node:assert/strict";
import { auth, buildCsv, getJson, login, setup, upload } from "../helpers.js";

async function importFor(context, name, rows, seed) {
  const token = await login(context.url, name);
  const { body } = await upload(context.url, token, buildCsv(rows, { seed }));
  return { token, importId: body.data.id };
}

test("keyset pagination walks every visible row exactly once in both directions", async (t) => {
  const context = await setup(t);
  const { token } = await importFor(context, "ana", 730, 31);
  await context.worker().runUntilIdle();

  for (const sort of ["saleDate", "-saleDate"]) {
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const query = new URLSearchParams({ sort, limit: "97", ...(cursor ? { cursor } : {}) });
      const { status, body } = await getJson(context.url, `/api/records?${query}`, token);
      assert.equal(status, 200);
      seen.push(...body.data);
      cursor = body.page.nextCursor;
      pages += 1;
    } while (cursor);
    assert.equal(pages, Math.ceil(730 / 97));
    assert.equal(seen.length, 730);
    assert.equal(new Set(seen.map((row) => row.id)).size, 730);
    const keys = seen.map((row) => `${row.saleDate}#${String(row.id).padStart(8, "0")}`);
    const expected = [...keys].sort();
    assert.deepEqual(keys, sort === "saleDate" ? expected : expected.reverse());
  }
});

test("summary totals equal the sum of the underlying records and respect filters", async (t) => {
  const context = await setup(t);
  const { token } = await importFor(context, "ana", 900, 41);
  await context.worker().runUntilIdle();

  let all = [];
  let cursor = null;
  do {
    const { body } = await getJson(context.url, `/api/records?limit=200${cursor ? `&cursor=${cursor}` : ""}`, token);
    all = all.concat(body.data);
    cursor = body.page.nextCursor;
  } while (cursor);

  const byRegion = (await getJson(context.url, "/api/reports/summary?groupBy=region&sort=-revenue&pageSize=200", token)).body;
  const revenue = byRegion.data.reduce((sum, row) => sum + row.revenueCents, 0);
  assert.equal(revenue, all.reduce((sum, row) => sum + row.amountCents, 0));
  assert.equal(byRegion.page.total, new Set(all.map((row) => row.region)).size);
  for (let index = 1; index < byRegion.data.length; index += 1) {
    assert.ok(byRegion.data[index - 1].revenueCents >= byRegion.data[index].revenueCents);
  }

  const filtered = (await getJson(context.url, "/api/reports/summary?groupBy=month&region=North&dateFrom=2024-03-01&dateTo=2024-05-31", token)).body;
  const expected = all.filter((row) => row.region === "North" && row.saleDate >= "2024-03-01" && row.saleDate <= "2024-05-31");
  assert.equal(filtered.data.reduce((sum, row) => sum + row.rows, 0), expected.length);
  assert.deepEqual(filtered.data.map((row) => row.key), ["2024-03", "2024-04", "2024-05"]);

  const page2 = (await getJson(context.url, "/api/reports/summary?groupBy=month&pageSize=5&page=2&sort=key", token)).body;
  assert.equal(page2.data.length, 5);
  assert.equal(page2.page.total, 24);
});

test("reports never include rows of other owners or of jobs that are not completed", async (t) => {
  const context = await setup(t);
  const ana = await importFor(context, "ana", 400, 51);
  await context.worker().runUntilIdle();
  const ben = await importFor(context, "ben", 300, 52);

  const benBefore = (await getJson(context.url, "/api/reports/summary?groupBy=region", ben.token)).body;
  assert.equal(benBefore.page.total, 0, "queued import is invisible");
  const anaRows = (await getJson(context.url, "/api/reports/summary?groupBy=region&pageSize=200", ana.token)).body.data
    .reduce((sum, row) => sum + row.rows, 0);
  assert.equal(anaRows, 400);

  await context.worker().runUntilIdle();
  const admin = await login(context.url, "admin");
  const total = (await getJson(context.url, "/api/reports/summary?groupBy=category&pageSize=200", admin)).body.data
    .reduce((sum, row) => sum + row.rows, 0);
  assert.equal(total, 700);
  const onlyBen = (await getJson(context.url, `/api/reports/summary?groupBy=category&pageSize=200&ownerId=${context.users.ben.id}`, admin)).body.data
    .reduce((sum, row) => sum + row.rows, 0);
  assert.equal(onlyBen, 300);
  assert.equal((await getJson(context.url, `/api/records?ownerId=${context.users.ana.id}`, ben.token)).status, 403);
});

test("CSV export escapes spreadsheet formulas and quotes", async (t) => {
  const context = await setup(t);
  const token = await login(context.url, "ana");
  const csv = [
    "date,region,category,product,quantity,unit_price",
    "2025-01-01,\"=HYPERLINK(\"\"x\"\")\",Books,P1,2,10.00",
    "2025-01-02,\"North, Upper\",Books,P2,1,5.50",
  ].join("\n");
  await upload(context.url, token, csv);
  await context.worker().runUntilIdle();
  const response = await fetch(`${context.url}/api/reports/summary.csv?groupBy=region&sort=key`, { headers: auth(token) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/csv/);
  assert.match(response.headers.get("content-disposition"), /summary-by-region\.csv/);
  const lines = (await response.text()).trim().split("\r\n");
  assert.deepEqual(lines, [
    "region,rows,quantity,revenue",
    "\"'=HYPERLINK(\"\"x\"\")\",1,2,20.00",
    "\"North, Upper\",1,1,5.50",
  ]);
});

test("invalid report queries are rejected before reaching the database", async (t) => {
  const context = await setup(t);
  const token = await login(context.url, "ana");
  for (const query of ["groupBy=product", "sort=-amount", "limit=500", "dateFrom=2025-13-01", "cursor=%%%", "region=a&region=b"]) {
    const path = query.startsWith("groupBy") || query.startsWith("sort=-amount") ? "/api/reports/summary" : "/api/records";
    const { status, body } = await getJson(context.url, `${path}?${query}`, token);
    assert.equal(status, 400, query);
    assert.match(body.error.code, /invalid_(query|cursor)/);
  }
});
