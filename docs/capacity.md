# Capacity planning

M1 defines the workload model and service objectives; M2 records the first measurements that are already available. The reproducible load test with three load levels (general specification §5) is an **M3** deliverable and will be added here.

## 1. Workload profile (assumptions)

| Dimension | Assumption | Source |
| --- | --- | --- |
| Users | 50 registered users, up to 20 active at the same time; 1–2 admins | Course-scale deployment |
| Data volume | Up to 1,000,000 rows in `sales_records` (e.g. 10 users × 100,000 rows); a single file ≤ 100,000–300,000 rows (≤ 50 MB) | Topic sheet (≥ 100,000 rows) × headroom |
| Write workload | Bursts of 5 uploads submitted together (topic sheet); about 20 imports per hour on a normal day | Topic sheet |
| Read workload | Each active user refreshes the import list every 1.5 s while a job runs (SPA polling) and requests a report or record page every ~10 s | SPA design |
| Mix at peak (per second, 20 active users) | ≈ 13 `GET /imports` (polling), ≈ 2 `GET /reports/summary`, ≈ 1 `GET /records`, < 0.1 uploads | Derived from the rows above |

## 2. Service objectives (to be verified in M3)

| Operation | Objective |
| --- | --- |
| `POST /api/imports` (100,000-row file, local network) | p95 < 1.5 s (upload transfer + hashing; never waits for processing) |
| `GET /api/imports`, `GET /api/imports/:id` | p95 < 100 ms |
| `GET /api/reports/summary`, `GET /api/records` (1,000,000 rows in table) | p95 < 300 ms while imports are running |
| Error rate at the target load | < 1 % (no 5xx caused by `SQLITE_BUSY`) |
| Import throughput | A 100,000-row file completes in < 30 s with 5 jobs queued |
| Recovery | A killed worker's job resumes within lease + one poll interval (≤ 16 s by default) |

## 3. First measurements (M2)

Environment for all numbers below: Node v22.23.5, 2 vCPU Intel Xeon @ 2.30 GHz, 7.8 GB RAM, Linux, SQLite (WAL) on local disk. Numbers from different machines must not be compared directly.

| Measurement | Result | Evidence |
| --- | --- | --- |
| Upload accepted (5 × 100,000-row files sent concurrently, incl. transfer) | 202 in ≈ 0.3–0.5 s each | `evidence/asy-crash-recovery.md` |
| Ingest throughput, one worker, final indexes | ≈ 16,400 rows/s (≈ 6 s per 100,000 rows) | `evidence/dbp-benchmark.md` |
| Ingest throughput without reporting indexes | ≈ 66,600 rows/s | same |
| 5 × 100,000 rows with a mid-run worker kill (2 slots) | all completed ≈ 35 s after the replacement worker started (includes lease wait) | `evidence/asy-crash-recovery.md` |
| Summary request latency **while** 5 imports run | p50 ≈ 55 ms, p95 ≈ 256 ms | same |
| Single report queries on 145,000 rows (no concurrent load) | 0.3–18 ms median depending on query | `evidence/dbp-benchmark.md` |

## 4. Expected bottleneck (hypothesis for M3)

The **single SQLite writer**. Chunk commits of concurrent imports serialise, and readers compete with checkpoints for disk and CPU on a 2-vCPU machine. The p95 of the summary endpoint during imports (≈ 256 ms) is already close to the 300 ms objective. Candidates if the M3 load test confirms this:

1. larger chunks (fewer, bigger transactions);
2. fewer or narrower indexes (ADR 0002 lists the write cost);
3. a summary cache invalidated when a job completes, since report data changes only then;
4. moving to PostgreSQL if write concurrency, not CPU, limits throughput.

## 5. M3 load-test plan

* Tool: k6, scripts under `load/`, results under `docs/evidence/load/`.
* Data: 1,000,000 rows seeded with `scripts/generate-csv.js` and imported through the worker.
* Levels: 5, 20 and 50 virtual users with the read mix above, plus a background upload of a 100,000-row file every minute; 3 minutes each after a 30 s warm-up.
* Reported: throughput (req/s), p50/p95 per endpoint, error rate, CPU and RSS of the Node process (`pidstat`), import completion times.
* Output: sustainable capacity against the objectives in §2, and the observed bottleneck.
