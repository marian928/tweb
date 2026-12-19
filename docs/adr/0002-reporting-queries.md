# ADR 0002 — Reporting queries: SQL aggregation, keyset pagination and covering indexes (DBP)

* Status: accepted (implemented and measured in M2; load-level validation in M3)
* Package: DBP — Data-Intensive Query Optimization

## Problem

Users filter, sort, aggregate and page through hundreds of thousands of rows (100,000 per imported file; several files per user). Loading rows into Node.js memory to aggregate them, or paging with large `OFFSET`s, does not scale. Reports must also hide rows of non-completed imports and other users' rows, which adds a join and a filter to every query.

## Options considered

**Where to aggregate**

| Option | Assessment |
| --- | --- |
| Load rows with Sequelize `findAll` and aggregate in JS | Rejected: O(n) memory and transfer per request; violates "avoid loading everything in memory". |
| Pre-computed summary tables updated by the worker | Fast reads, but every filter combination needs its own table; consistency with failures/retries becomes another invariant. Kept as an M3 option if load tests demand it. |
| **`GROUP BY` in SQL with bound filters** | Chosen: the database does the work and only grouped rows cross the boundary. |

**Pagination**

| Option | Assessment |
| --- | --- |
| `LIMIT/OFFSET` for records | Rejected for records: cost grows with the offset (the database still walks the skipped rows), and rows shift between pages while imports complete. Measured: 35 ms for a page halfway into 100k rows even with the best index, vs 0.33 ms with a cursor. |
| **Keyset (cursor) on `(saleDate, id)`** | Chosen for records: constant cost per page, stable under inserts. The cursor is opaque base64url JSON, validated on input. |
| `LIMIT/OFFSET` for summaries | Kept: grouped results are small (≤ a few hundred groups), so offset cost is negligible and page numbers are convenient for the UI. |

**Indexes**

| Option | Assessment |
| --- | --- |
| No secondary indexes | Every query is a full table scan + temporary B-tree sort. |
| "Naive" B-tree indexes on the filter columns | Great for record pages, but **slowed aggregates down 1.8–4.6×**: the index narrows the rows, then each match needs a random lookup into the table. |
| **Covering indexes for aggregates + plain indexes for record pages** | Chosen: aggregate queries read only the index (`USING COVERING INDEX`). |

## Decision

* All report SQL is built in `src/services/reports.js`: filters are bound parameters; grouping and sort expressions come from fixed whitelists; ordinary users are always scoped with `ownerId = :me`; every query joins `jobs … status = 'completed'`.
* `ownerId` is denormalised onto `sales_records` so scoped queries start from an `(ownerId, …)` index.
* Final indexes (`src/db/indexes.js`):
  * `sales_records_owner_date (ownerId, saleDate, id)` — record pages / keyset;
  * `sales_records_owner_region_date (ownerId, region, saleDate)` — region-filtered pages;
  * `sales_records_owner_date_agg (ownerId, saleDate, importId, region, category, quantity, amountCents)` — covering, per-owner aggregates by date range;
  * `sales_records_owner_category_agg (ownerId, category, saleDate, importId, region, quantity, amountCents)` — covering, category-filtered aggregates;
  * `sales_records_date_agg (saleDate, id, importId, ownerId, region, category, quantity, amountCents)` — covering, admin queries across owners;
  * `jobs_status_lease`, `imports_owner_created` — worker claim and import history.
* `ANALYZE` runs after index creation so the planner has statistics.

## Experiment

`npm run bench:dbp` → `docs/evidence/dbp-benchmark.md`. 145,000 rows (100,000 for the main user) are loaded through the real worker. Seven representative queries are measured at three stages with `EXPLAIN QUERY PLAN` and median/p95 over 15 runs, on the same machine and in the same run:

| Query | none | naive | final |
| --- | --- | --- | --- |
| Q1 newest record page (one user) | 14.5 ms | 0.35 ms | **0.31 ms (47×)** |
| Q3 keyset page at 50 % depth | 13.5 ms | 0.39 ms | **0.33 ms (41×)** |
| Q4 same page via OFFSET (rejected) | 64.8 ms | 48.6 ms | 35.1 ms |
| Q5 revenue by month, 1 year (one user) | 27.9 ms | 127.6 ms ✗ | **18.0 ms (1.6×)** |
| Q6 revenue by region, one category | 10.9 ms | 32.5 ms ✗ | **4.3 ms (2.6×)** |
| Q7 admin: by category, all owners, 1 month | 9.3 ms | 16.8 ms ✗ | **2.2 ms (4.3×)** |

The plans confirm the mechanism: `SCAN r … USE TEMP B-TREE` (none) → `SEARCH r USING INDEX naive_owner_date` (naive, table lookups per row) → `SEARCH r USING COVERING INDEX sales_records_owner_date_agg` (final). Row counts are identical at all stages.

The same change also shows up end to end. During the ASY demo, while five imports were running, `GET /api/reports/summary` had p50 ≈ 325 ms with the naive indexes and ≈ 55 ms with the final ones.

Correctness of pagination and aggregation is covered by `tests/integration/reports.test.js` (every row exactly once in both directions; totals equal the sum of the records; forged cursors rejected).

## Consequences and limitations

* **Write amplification**: with the final indexes, ingest drops from ≈ 66,600 to ≈ 16,400 rows/s (a 100,000-row file takes ≈ 6 s instead of ≈ 1.5 s on the reference machine). This is acceptable because imports are asynchronous and reports are read far more often. If M3 load tests show ingest as the bottleneck, the candidates are: dropping `owner_region_date` (partly covered by the aggregate index), or dropping indexes during bulk load for very large files.
* Q5 still needs a temporary B-tree for `GROUP BY month` because the month is a computed expression; a stored `saleMonth` column would remove it if needed.
* Absolute timings depend on the machine; only same-run comparisons are meaningful.
* `COUNT(*)` for the summary total re-runs the grouping; acceptable for small group counts.
