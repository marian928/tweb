# ADR 0001 — Asynchronous import jobs with a database queue, leases and checkpoints (ASY)

* Status: accepted (implemented in M2)
* Package: ASY — Asynchronous Jobs and Recovery

## Problem

Importing a 100,000-row CSV (validation + insertion) takes seconds, and the topic requires at least 5 concurrent jobs. An HTTP request must not be held until processing ends. A worker can die at any moment (crash, `kill -9`, deploy); the import must then neither be lost nor applied twice, and a job that failed must never look completed.

## Options considered

| Option | Pros | Cons |
| --- | --- | --- |
| A. Process inside the request | Trivial | Blocks the request for seconds; a dropped connection or crash leaves a half-applied import; violates the topic's "no HTTP request held until completion". |
| B. In-memory queue (array + `setImmediate`) in the API process | Simple, fast | Jobs vanish on restart; no recovery; impossible to run a second worker. |
| C. External broker (Redis + BullMQ, RabbitMQ) | Mature retries, visibility timeouts, dashboards | Extra infrastructure to install and run; the queue and the data live in two systems, so "applied exactly once" needs a second mechanism anyway. |
| **D. Persistent queue in the same SQLite database: `jobs` table + leases + checkpoints** | One transaction can update the checkpoint and insert the chunk together; survives crashes; works with in-process and standalone workers; no extra infrastructure | SQLite has one writer at a time; lease timing must be tuned; we implement claim/lease logic ourselves. |

## Decision

Option **D**.

* Upload stores the file and creates `imports` + `jobs(status = queued)` in one transaction, then answers **202**.
* Workers **claim** with an atomic conditional `UPDATE` (only one can win), holding a **lease** (`leaseOwner`, `leaseExpiresAt`, 15 s by default) that is renewed at every checkpoint.
* Every 1,000 rows, **one transaction** renews the lease, advances the checkpoint (`processedRows`) and inserts the chunk's records and row errors. Either all of it is durable or none of it is.
* Every worker write is **fenced** by `leaseOwner = me AND status = running`. A worker that was presumed dead but wakes up gets `LeaseLostError` and stops writing.
* After a crash, the lease expires and any worker **reclaims** the job (`attempts + 1`), skips rows `≤ processedRows` and continues. `UNIQUE(importId, rowNumber)` + `INSERT OR IGNORE` is a second line of defence against duplicate rows.
* A job interrupted `maxAttempts` (3) times is failed as `worker_lost`, so a "poison" file cannot crash workers forever. An admin can requeue it explicitly.
* Same file uploaded again (same owner, same SHA-256) returns the existing import (**200**, `duplicate: true`): the unique index `imports(ownerId, contentHash)` makes this hold under concurrency.
* The state machine exists in code (`src/domain/job-state.js`) and as a SQLite trigger.

## Experiment / verification

* `npm run demo:asy` → `docs/evidence/asy-crash-recovery.md`: API and worker run as **separate processes**. Five 100,000-row files are uploaded concurrently (all 202, ≈0.3–0.5 s each, including the upload itself). Worker A is killed with `SIGKILL` after 120,000 committed rows while holding two jobs. Those jobs stay `running` (never `completed`) and contribute 0 rows to reports. Worker B reclaims them after the 3 s demo lease. All five end `completed` with `stored rows = valid rows`, `distinct row numbers = stored rows` and `rows with errors = invalid rows`.
* Deterministic tests (`tests/integration/worker.test.js`) with a controllable clock:
  * crash after the 2nd chunk → no reclaim before the lease expires → reclaim afterwards → exact row counts, `attempts = 2`;
  * lease stolen mid-job → the old worker's next checkpoint is rejected (fencing) and it abandons;
  * repeated crashes → `failed / worker_lost`, no rows left;
  * transient error → job goes back to `queued` and resumes from its checkpoint;
  * five concurrent jobs processed by two workers × two slots → all complete with exact counts;
  * DB trigger rejects `failed → completed`, `queued → completed` and inconsistent counters.

## Consequences and limitations

* SQLite allows one writer: chunks from parallel jobs are serialised at commit time. Parsing and validation still overlap. For much higher ingest rates the same design moves to PostgreSQL (`SELECT … FOR UPDATE SKIP LOCKED`).
* Recovery latency is bounded by the lease length (15 s default). A shorter lease reacts faster but risks a slow worker losing its lease. Renewal happens every 1,000 rows, which is far below the lease on the reference machine.
* Progress is approximate before completion: the upload counts lines (`estimatedRows`), and quoted multi-line fields would inflate that estimate.
* Cancelling a **running** job is not supported (only `queued`); planned for M3 as a `cancelRequested` flag checked at checkpoints.
* Failed imports delete their rows in the same transaction that marks them failed; for very large files this transaction is long (documented risk for M3 load tests).
