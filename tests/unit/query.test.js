import test from "node:test";
import assert from "node:assert/strict";
import { field, parseId, parseQuery } from "../../src/http/query.js";
import { buildRecordsQuery, buildSummaryQuery, decodeCursor, encodeCursor } from "../../src/services/reports.js";
import { ApiError } from "../../src/domain/errors.js";

const schema = {
  sort: field.enumOf(["a", "-a"], "a"),
  page: field.int(1, 50, 1),
  from: field.date(),
  name: field.text(5),
};

const rejects = (query, code = "invalid_query") =>
  assert.throws(() => parseQuery(query, schema), (error) => error instanceof ApiError && error.code === code && error.status === 400);

test("parseQuery applies defaults and converts types", () => {
  assert.deepEqual(parseQuery({}, schema), { sort: "a", page: 1 });
  assert.deepEqual(parseQuery({ sort: "-a", page: "7", from: "2024-02-29", name: " ab " }, schema),
    { sort: "-a", page: 7, from: "2024-02-29", name: "ab" });
});

test("parseQuery rejects unknown, repeated, blank and out-of-range values", () => {
  rejects({ extra: "1" });
  rejects({ sort: ["a", "-a"] });
  rejects({ sort: "  " });
  rejects({ sort: "b" });
  rejects({ page: "0" });
  rejects({ page: "51" });
  rejects({ page: "01" });
  rejects({ page: "2.5" });
  rejects({ from: "2023-02-29" });
  rejects({ from: "29-02-2024" });
  rejects({ name: "toolong" });
});

test("parseId accepts only positive integers", () => {
  assert.equal(parseId("42", "Import"), 42);
  for (const value of ["0", "-1", "1e3", "abc", undefined]) {
    assert.throws(() => parseId(value, "Import"), (error) => error.code === "invalid_id");
  }
});

test("cursors round-trip and malformed cursors are rejected", () => {
  const cursor = encodeCursor({ saleDate: "2025-01-02", id: 17 });
  assert.deepEqual(decodeCursor(cursor), { saleDate: "2025-01-02", id: 17 });
  const bad = [
    "not-base64-json",
    Buffer.from(JSON.stringify({ d: "2025-01-02" })).toString("base64url"),
    Buffer.from(JSON.stringify({ d: "x", i: 1 })).toString("base64url"),
    Buffer.from(JSON.stringify({ d: "2025-01-02", i: 0 })).toString("base64url"),
  ];
  for (const value of bad) assert.throws(() => decodeCursor(value), (error) => error.code === "invalid_cursor");
});

test("ordinary users are always scoped to their own rows", () => {
  const user = { id: 5, role: "user" };
  const { sql, replacements } = buildRecordsQuery(user, { sort: "saleDate", limit: 10 });
  assert.match(sql, /r\."ownerId" = :ownerId/);
  assert.equal(replacements.ownerId, 5);
  assert.equal(replacements.limit, 11);
  assert.throws(() => buildRecordsQuery(user, { sort: "saleDate", limit: 10, ownerId: 6 }), (error) => error.status === 403);
});

test("admins see all owners unless they filter, and filters stay parameterized", () => {
  const admin = { id: 1, role: "admin" };
  const all = buildSummaryQuery(admin, { groupBy: "region", sort: "-revenue", page: 2, pageSize: 10, region: "x' OR 1=1 --" });
  assert.doesNotMatch(all.sql, /ownerId/);
  assert.doesNotMatch(all.sql, /OR 1=1/);
  assert.equal(all.replacements.region, "x' OR 1=1 --");
  assert.equal(all.replacements.offset, 10);
  const filtered = buildSummaryQuery(admin, { groupBy: "month", sort: "key", page: 1, pageSize: 5, ownerId: 3 }, { paginate: false });
  assert.match(filtered.sql, /substr/);
  assert.equal(filtered.replacements.ownerId, 3);
  assert.equal(filtered.replacements.limit, undefined);
  assert.throws(() => buildSummaryQuery(admin, { groupBy: "region", sort: "key", page: 1, pageSize: 5, dateFrom: "2025-02-01", dateTo: "2025-01-01" }),
    (error) => error.code === "invalid_query");
});

test("descending keyset cursor uses the reversed comparison", () => {
  const cursor = encodeCursor({ saleDate: "2025-05-05", id: 9 });
  const asc = buildRecordsQuery({ id: 1, role: "admin" }, { sort: "saleDate", limit: 3, cursor });
  const desc = buildRecordsQuery({ id: 1, role: "admin" }, { sort: "-saleDate", limit: 3, cursor });
  assert.match(asc.sql, /"saleDate" > :cursorDate/);
  assert.match(desc.sql, /"saleDate" < :cursorDate/);
  assert.match(desc.sql, /ORDER BY r\."saleDate" DESC, r\."id" DESC/);
});
