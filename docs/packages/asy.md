# Package ASY — Asynchronous Jobs and Recovery

| | |
| --- | --- |
| Injected requirement | Long-running operation with prompt submission, status, result and safe failure behaviour. |
| Required verification | Multiple jobs, failed job, worker interruption, duplicate request handling. Topic-specific: **safe worker interruption/recovery**. |
| Decision record | [`../adr/0001-async-import-jobs.md`](../adr/0001-async-import-jobs.md) |
| Status at M2 | Implemented and verified (this is the "first demonstrable package scenario" for M2). |

## How each required verification is met

| Verification | Mechanism | Test / evidence |
| --- | --- | --- |
| Prompt submission | Upload is streamed to disk and answered with **202 + Location**; processing happens in a worker. | `imports.test.js` › *upload answers 202 immediately*; demo step 1 (5 × 100k rows, 202 in ≈0.3–0.5 s each). |
| Status and result | `GET /api/imports/:id` exposes `status`, `progress`, counters, `outcomeCode`, `errorCode/Message`; `GET …/errors` lists rejected rows. | `worker.test.js` › *processes an upload to completion*. |
| Multiple jobs | Persistent queue in `jobs`; N workers × M slots claim atomically. | `worker.test.js` › *five concurrent jobs*; demo (5 jobs, 2 worker processes in sequence). |
| Failed job | Header/format/budget/missing-file failures → `failed` with code; rows removed; never shown completed (code + DB trigger). | `worker.test.js` › *rows above the error budget…*, *broken files fail deterministically…*, *the database itself refuses…*. |
| **Worker interruption** | Lease + checkpoint + fenced writes; reclaim after lease expiry; resume from `processedRows`; `UNIQUE(importId,rowNumber)`. | `worker.test.js` › *a worker killed mid-job is recovered…*, *stale worker cannot write…*; **`npm run demo:asy`** with a real `SIGKILL` → [`../evidence/asy-crash-recovery.md`](../evidence/asy-crash-recovery.md). |
| Poison job | After `maxAttempts` interruptions → `failed / worker_lost`. | `worker.test.js` › *repeated interruptions exhaust attempts…*. |
| Transient error | Job released to `queued` with its checkpoint; next attempt resumes. | `worker.test.js` › *unexpected processing errors release the job…*. |
| **Duplicate requests** | `UNIQUE(ownerId, contentHash)`: re-upload → 200 + existing import, no new job; holds under 10 parallel identical uploads. | `imports.test.js` › *the same file is never imported twice…*; demo step 2. |
| Admin recovery | `POST /api/imports/:id/retry` (admin only, only from `failed`). | `worker.test.js` › *an admin can requeue a failed job…*; `imports.test.js` › permissions. |

## How to reproduce

```bash
npm test                     # deterministic ASY tests (controllable clock)
npm run demo:asy             # real processes + SIGKILL, writes docs/evidence/asy-crash-recovery.{md,json}
```

Manual variant with two terminals:

```bash
RUN_WORKER=false SEED_PASSWORD=dev-password npm start      # API only
WORKER_LEASE_MS=3000 WORKER_CHUNK_DELAY_MS=20 npm run worker  # worker; kill it with Ctrl+\ or kill -9 mid-import
# start `npm run worker` again: after ~3 s it reclaims the job and finishes it
```

## Limitations (to revisit in M3)

* A running job cannot be cancelled yet.
* SQLite's single writer serialises chunk commits across jobs.
* Recovery waits for the lease to expire (15 s by default, 3 s in the demo).
