import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedFromStatuses, canTransition, JobStatus, listTransitions, nextStatus, TransitionError,
} from "../../src/domain/job-state.js";
import { CSV_COLUMNS, validateHeader, validateRow } from "../../src/domain/csv-schema.js";
import { evaluateImport } from "../../src/domain/import-policy.js";
import { createMutex } from "../../src/lib/mutex.js";
import { hashPassword, verifyPassword } from "../../src/lib/security.js";
import { FAST_COST } from "../helpers.js";

test("state machine allows only the documented transitions per actor", () => {
  assert.equal(nextStatus("claim", JobStatus.QUEUED, "worker"), JobStatus.RUNNING);
  assert.equal(nextStatus("complete", JobStatus.RUNNING, "worker"), JobStatus.COMPLETED);
  assert.equal(nextStatus("cancel", JobStatus.QUEUED, "owner"), JobStatus.CANCELLED);
  assert.equal(nextStatus("retry", JobStatus.FAILED, "admin"), JobStatus.QUEUED);

  assert.equal(canTransition("complete", JobStatus.FAILED, "worker"), false);
  assert.equal(canTransition("cancel", JobStatus.RUNNING, "owner"), false);
  assert.equal(canTransition("retry", JobStatus.FAILED, "owner"), false);
  assert.equal(canTransition("retry", JobStatus.COMPLETED, "admin"), false);

  assert.throws(() => nextStatus("explode", JobStatus.QUEUED, "admin"), (error) => error instanceof TransitionError && error.reason === "unknown_action");
  assert.throws(() => nextStatus("claim", JobStatus.QUEUED, "owner"), (error) => error.reason === "actor_not_allowed");
  assert.throws(() => nextStatus("claim", JobStatus.COMPLETED, "worker"), (error) => error.reason === "invalid_transition");
  assert.throws(() => allowedFromStatuses("toString"), TransitionError);
  assert.deepEqual(allowedFromStatuses("cancel"), [JobStatus.QUEUED]);
  assert.ok(listTransitions().length >= 6);
});

test("no transition ever leads out of completed or cancelled", () => {
  for (const { action, actors } of listTransitions()) {
    for (const actor of actors) {
      assert.equal(canTransition(action, JobStatus.COMPLETED, actor), false, `${action} by ${actor}`);
      assert.equal(canTransition(action, JobStatus.CANCELLED, actor), false, `${action} by ${actor}`);
    }
  }
});

test("header validation is exact but tolerates BOM, case and whitespace", () => {
  assert.equal(validateHeader(CSV_COLUMNS).ok, true);
  assert.equal(validateHeader(["\uFEFFDate", " Region", "CATEGORY", "product", "quantity", "unit_price "]).ok, true);
  assert.equal(validateHeader(["date", "region"]).ok, false);
  assert.equal(validateHeader(["date", "region", "category", "product", "qty", "unit_price"]).ok, false);
});

test("valid rows are normalized into integer cents", () => {
  const result = validateRow(["2025-03-01", " North ", "Books", "BOO-1", "3", "12.5"]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.record, {
    saleDate: "2025-03-01", region: "North", category: "Books", product: "BOO-1",
    quantity: 3, unitPriceCents: 1250, amountCents: 3750,
  });
});

test("each invalid field is reported with its own message", () => {
  const cases = [
    [["2025-02-30", "N", "C", "P", "1", "1"], "date"],
    [["1999-12-31", "N", "C", "P", "1", "1"], "date"],
    [["2025-01-01", "", "C", "P", "1", "1"], "region"],
    [["2025-01-01", "N", "x".repeat(61), "P", "1", "1"], "category"],
    [["2025-01-01", "N", "C", "", "1", "1"], "product"],
    [["2025-01-01", "N", "C", "P", "0", "1"], "quantity"],
    [["2025-01-01", "N", "C", "P", "10001", "1"], "quantity"],
    [["2025-01-01", "N", "C", "P", "1.5", "1"], "quantity"],
    [["2025-01-01", "N", "C", "P", "1", "0"], "unit_price"],
    [["2025-01-01", "N", "C", "P", "1", "1.999"], "unit_price"],
    [["2025-01-01", "N", "C", "P", "1", "-4"], "unit_price"],
  ];
  for (const [cells, fieldName] of cases) {
    const result = validateRow(cells);
    assert.equal(result.ok, false, cells.join(","));
    assert.deepEqual(result.errors.map((error) => error.field), [fieldName], cells.join(","));
  }
  assert.deepEqual(validateRow(["2025-01-01", "N"]).errors.map((error) => error.field), ["row"]);
  assert.deepEqual(validateRow(null).errors.map((error) => error.field), ["row"]);
  assert.equal(validateRow(["bad", "", "", "", "x", "y"]).errors.length, 6);
});

test("import policy applies the documented 10% error budget", () => {
  assert.deepEqual(evaluateImport({ totalRows: 0, invalidRows: 0 }).code, "empty_file");
  assert.equal(evaluateImport({ totalRows: 100, invalidRows: 0 }).code, "clean");
  assert.equal(evaluateImport({ totalRows: 100, invalidRows: 10 }).outcome, "completed");
  assert.equal(evaluateImport({ totalRows: 100, invalidRows: 10 }).code, "completed_with_rejected_rows");
  const failed = evaluateImport({ totalRows: 100, invalidRows: 11 });
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.code, "error_budget_exceeded");
  assert.equal(evaluateImport({ totalRows: 10, invalidRows: 0, errorBudget: 0 }).outcome, "completed");
  assert.throws(() => evaluateImport({ totalRows: -1, invalidRows: 0 }), TypeError);
  assert.throws(() => evaluateImport({ totalRows: 5, invalidRows: 6 }), TypeError);
  assert.throws(() => evaluateImport({ totalRows: 5, invalidRows: 1, errorBudget: 2 }), TypeError);
});

test("mutex runs tasks one at a time and survives failures", async () => {
  const run = createMutex();
  const order = [];
  const slow = run(async () => { order.push("a-start"); await new Promise((r) => setTimeout(r, 20)); order.push("a-end"); });
  const failing = run(async () => { order.push("b"); throw new Error("boom"); });
  const last = run(async () => { order.push("c"); return 7; });
  await slow;
  await assert.rejects(failing, /boom/);
  assert.equal(await last, 7);
  assert.deepEqual(order, ["a-start", "a-end", "b", "c"]);
});

test("password hashes are salted, parameterized and verifiable", async () => {
  const first = await hashPassword("secret", FAST_COST);
  const second = await hashPassword("secret", FAST_COST);
  assert.notEqual(first.passwordHash, second.passwordHash);
  assert.equal(JSON.parse(first.passwordParams).N, FAST_COST.N);
  assert.equal(await verifyPassword("secret", first), true);
  assert.equal(await verifyPassword("Secret", first), false);
});
