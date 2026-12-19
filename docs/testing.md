# Testing

## 1. Strategy and test plan

| Level | Tool | What it proves | Location | Milestone |
| --- | --- | --- | --- | --- |
| Unit | `node:test` | Business rules without I/O: state machine (transitions × actors), CSV header/row validation, error-budget policy, strict query parsing, cursor encoding, SQL scoping (user always scoped, filters bound), mutex, password hashing. | `tests/unit/` | M2 ✔ |
| Integration — API + persistence | `node:test` + real HTTP server on an ephemeral port + file-backed SQLite per test | Auth, permissions (positive and negative), uploads, dedup under concurrency, import history, errors, cancel/retry, records and reports correctness, CSV export. | `tests/integration/auth.test.js`, `imports.test.js`, `reports.test.js` | M2 ✔ |
| Integration — worker (ASY) | Same, with a controllable clock and crash hooks | Completion, crash + lease-expiry recovery, fencing, attempts exhaustion, transient errors, failure policies, DB triggers, 5 concurrent jobs. | `tests/integration/worker.test.js` | M2 ✔ |
| Package experiments | Node scripts | Real-process SIGKILL recovery (ASY); query plans and timings before/after indexes (DBP). | `scripts/demo-worker-crash.js`, `scripts/bench-queries.js` | M2 ✔ |
| End-to-end | Playwright (Chromium) | Login → upload → progress → completed → summary in the built SPA served by Express. | `tests/e2e/` | **M3** (manual browser check done in M2) |
| Load | k6 | Three load levels + capacity estimate (see `capacity.md`). | `load/` | **M3** |

Each integration test creates its own temporary SQLite file and upload directory, seeds the three demo users with a cheap scrypt cost (N = 2^10, used only in tests), and deletes everything afterwards. Tests are independent and can run in any order. `--test-concurrency=1` keeps the output readable and avoids CPU contention on small machines.

### Topic-critical invariants and where they are tested

| Invariant (see `requirements.md` §5) | Tests |
| --- | --- |
| INV-1 same import never applied twice | `imports.test.js` › *the same file is never imported twice for the same owner, even concurrently* (10 parallel uploads → 1 import, 1 job) |
| INV-2 no duplicate rows after resume | `worker.test.js` › *a worker killed mid-job is recovered…* (`COUNT(DISTINCT rowNumber) = COUNT(*)`) |
| INV-3 failed never shown as completed | `worker.test.js` › *rows above the error budget…*, *the database itself refuses illegal job transitions…*; `domain.test.js` › *no transition ever leads out of completed or cancelled* |
| INV-4 consistent counters on completion | `worker.test.js` › trigger test (`completed_job_counts_mismatch`) and counter assertions in every worker test |
| INV-5 reports only show completed jobs | `reports.test.js` › *reports never include rows of other owners or of jobs that are not completed*; crash test asserts 0 report rows mid-job |
| INV-6 fencing | `worker.test.js` › *a stale worker cannot write after losing its lease* |
| INV-7 amount consistency | `domain.test.js` (cents arithmetic) + DB trigger on insert |

### Negative tests (validation and permissions)

* Validation: malformed JSON, missing login fields, wrong upload media type, empty upload, wrong CSV header, oversize upload, unknown/repeated/blank query parameters, out-of-range page sizes, impossible dates, `dateFrom > dateTo`, forged cursors, non-numeric ids, every invalid CSV field.
* Authentication: no header, wrong scheme, token in a cookie, revoked token, expired token, disabled user.
* Authorization: user → admin endpoint (403), user → `ownerId` filter (403), user → another user's import/errors/cancel (404), user → retry (403), illegal transitions (409).

## 2. Running

```bash
npm test               # all 39 tests (~5 s)
npm run test:unit
npm run test:integration
npm run coverage       # c8 report + thresholds + docs/evidence/coverage-summary.md
```

## 3. Coverage (M2 initial report)

Full table: [`evidence/coverage-summary.md`](evidence/coverage-summary.md); HTML report in `coverage/` after running `npm run coverage`.

| Scope | Statements | Branches |
| --- | --- | --- |
| Backend `src/` (excluding entry points) | **97.5 %** | **91.5 %** |
| Project thresholds (enforced by `.c8rc.json`) | ≥ 70 % | ≥ 60 % |

**Exclusions and why:** `src/server.js` and `src/worker/run.js` are process entry points (environment wiring, signal handling). They are exercised by `npm run demo:asy` (both run as real processes) and by the manual production check, not by unit tests. `src/config.js` only parses environment variables. The React client and `scripts/` are outside `src/` and not counted; the client gets E2E coverage in M3.

**How to read the numbers:** c8 uses V8's built-in coverage, which reports statements at line granularity. High coverage says these lines ran during tests. It does not prove they are correct. Correctness comes from the assertions listed above.

## 4. Known gaps and risks

| Gap | Risk | Plan |
| --- | --- | --- |
| No automated E2E test yet; SPA verified manually in a real browser | UI regressions (polling, error display) unnoticed | Playwright test in M3 (required) |
| No load test yet | Unknown behaviour under many concurrent readers + writers; SQLite single-writer contention | k6 at three levels in M3 (`capacity.md`) |
| Cross-process crash recovery is verified by `npm run demo:asy`, not inside `npm test` | A regression would be caught only when the demo is run | Run the demo in the M3 CI/check script |
| `SQLITE_BUSY` retry path not forced in tests | Retry misconfiguration under heavy cross-process writes | Add a contention test with two processes in M3 |
| Client abort in the middle of an upload not tested | Leftover temp files | Temp files are removed in `finally`; add a test in M3 |
| Login timing uniformity not measured | User enumeration by timing | Dummy-hash verification is implemented; measure in M3 (SEC is not an assigned package) |
| `seed.js` missing-password branch untested | Low | — |
