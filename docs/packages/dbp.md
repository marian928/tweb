# Package DBP — Data-Intensive Query Optimization

| | |
| --- | --- |
| Injected requirement | Filtering/sorting/aggregation over substantial data volume; avoid loading everything in memory. |
| Required verification | Reproducible seeded data (default 100,000 main rows), query plan, before/after timings, correct pagination. Topic-specific: **query plans and before/after index optimisation**. |
| Decision record | [`../adr/0002-reporting-queries.md`](../adr/0002-reporting-queries.md) |
| Status at M2 | Implemented, measured and tested. Load-level validation (k6, three load levels) is M3. |

## How each required verification is met

| Verification | Mechanism | Evidence |
| --- | --- | --- |
| Reproducible seeded data | `scripts/lib/dataset.js`: seeded PRNG (mulberry32), configurable rows and invalid ratio; `npm run generate:csv -- --rows 100000`. The benchmark loads it through the real worker. | [`../evidence/dbp-benchmark.md`](../evidence/dbp-benchmark.md) (145,000 rows, 100,000 for the main user). |
| No full loading in memory | Aggregation in SQL (`GROUP BY`); records streamed page by page (keyset, `limit ≤ 200`); CSV import parsed as a stream. | `src/services/reports.js`, `src/worker/worker.js`. |
| Query plans | `EXPLAIN QUERY PLAN` captured for 7 queries at three stages. | Benchmark file, section *Query plans*. |
| Before/after timings | Median + p95 of 15 runs per query, same run, same machine: none → naive → final indexes; plus ingest cost. | Benchmark table; summary in ADR 0002. |
| Correct pagination | Keyset walk returns every row exactly once in both directions; summary pages and totals checked against the records; forged cursors rejected. | `tests/integration/reports.test.js`, `tests/unit/query.test.js`. |

## Headline results (reference machine, 2 vCPU)

* Record pages: 14.5 ms → 0.31 ms (47×). A page halfway into the data: keyset 0.33 ms vs OFFSET 35 ms.
* Aggregates: plain indexes made them **slower** (up to 4.6×) because of per-row table lookups. Covering indexes made them 1.6–4.3× faster than the baseline.
* Cost: ingest throughput 66.6k → 16.4k rows/s with the final indexes.

## How to reproduce

```bash
npm run bench:dbp            # ~1 minute; writes docs/evidence/dbp-benchmark.{md,json}
BENCH_ROWS=200000 npm run bench:dbp   # larger dataset
```
