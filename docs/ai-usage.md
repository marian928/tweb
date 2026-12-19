# AI usage

The general specification (§8) requires a summary of the AI tools used and **one significant engineering case per student**. Full transcripts are not required.

## 1. Tools used

| Tool | Used for | How the output was checked |
| --- | --- | --- |
| Claude (Anthropic), agentic coding session | Drafting the M1 analysis and design documents and implementing the M2 backend, tests, scripts and SPA skeleton from the course specifications (`00-general-specifications`, `01-architectural-challenges`, topic sheet 4). | Every change was run: the full test suite, coverage thresholds, the ASY crash demo with real processes, the DBP benchmark, and a manual browser check of the SPA in production mode. Numbers in the docs are copied from generated evidence files, not estimated. |

> **To do by each team member before submission:** read the code paths you will defend (auth middleware, upload service, worker protocol, report SQL), run `npm test`, `npm run demo:asy` and `npm run bench:dbp` yourself, and add or adjust the tools list above if you used others (e.g. Codex in VS Code).

## 2. Engineering cases found during development

These are real defects and decisions from building this project. Each one was found by running something, not by reading.

### Case A — the worker never processed anything (Sequelize + SQLite affected-row count)

* **Requirement:** a worker must claim a queued job atomically: a conditional `UPDATE`, accepted only if exactly one row changed.
* **Agent contribution:** wrote the claim as `const [, meta] = await sequelize.query("UPDATE …")` and checked `meta.changes === 1`.
* **Verification that exposed it:** a smoke test uploaded 20,000 rows. After 3 s the job was `running` with 0 processed rows. Running the worker directly showed `runOnce()` returning `null` although the row had been updated.
* **Issue:** for a raw query with no `type`, Sequelize's SQLite dialect returns an empty statement object, so `meta.changes` is `undefined`. The claim succeeded in the database but was treated as lost. The job then stayed leased by a worker that did nothing with it.
* **Correction:** use `type: QueryTypes.UPDATE`, which returns `[undefined, affectedRows]`, in all three conditional updates (claim, fenced checkpoint, cancel/retry).
* **Outcome:** 5,000 rows processed in < 0.2 s. Fencing and claiming are covered by dedicated tests (`worker.test.js`), so a regression would fail `npm test`.

### Case B — "add indexes" made the reports slower

* **Requirement (DBP):** query plans and before/after timings for index optimisation.
* **Agent contribution:** first added plain B-tree indexes on the filter columns (`ownerId, saleDate`, `ownerId, region, saleDate`, …).
* **Verification that exposed it:** the benchmark showed record pages 23–42× faster but **aggregate reports 1.8–4.6× slower** than with no index. `EXPLAIN QUERY PLAN` showed `SEARCH … USING INDEX` followed by a table lookup for every matching row, on queries that touch about half the table.
* **Correction:** covering indexes containing every column the aggregates read. The plan now says `USING COVERING INDEX`. The benchmark keeps all three stages (none / naive / final), and the write cost (66.6k → 16.4k rows/s) is documented as a trade-off.
* **Outcome:** aggregates 1.6–4.3× faster than baseline; summary latency during heavy imports fell from p50 ≈ 325 ms to ≈ 55 ms.

### Case C — two triggers, undefined order

* **Issue:** a test expected `invalid_job_transition` for `queued → completed` but sometimes received `completed_job_counts_mismatch`. Both `BEFORE UPDATE` triggers applied, and SQLite does not guarantee trigger order.
* **Correction:** one trigger whose body checks the transition first and then the counters.
* **Outcome:** deterministic error codes; both rules still enforced at the database level.

## 3. Individual cases

> **Each student must write their own case here** (requirement → agent's contribution → what *you* inspected → defect/limitation or verification → correction → result). You may base it on one of the cases above if you reproduce and explain it yourself, or on work you do in M3. This part cannot be written for you: it has to describe your own inspection.

| Student | Case |
| --- | --- |
| _name_ | _…_ |
