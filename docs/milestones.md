# Milestones

Checklist against the general specification (§10) and topic sheet 4 (§7). M3 items are listed so the remaining work is visible.

## M1 — Analysis / design ✔

| Required | Where |
| --- | --- |
| Repository and team | This repository; team table in `README.md` (_to fill in_) |
| Requirements, roles, workflows (use cases, actors) | `requirements.md` §2 (actors + permission matrix), §4 (four workflows with acceptance criteria) |
| Rules and invariants | `requirements.md` §5 (INV-1…INV-7, partial-data policy) |
| Initial schema | `architecture.md` §3 (ER diagram + constraints) |
| API | `architecture.md` §4 |
| Architecture sketch | `architecture.md` §1, §2, §5 |
| Alternatives for both packages | `adr/0001-async-import-jobs.md` (ASY: 4 options), `adr/0002-reporting-queries.md` (DBP: aggregation, pagination, index options) |
| Workload profile / assumptions | `capacity.md` §1–2 |
| Test plan | `testing.md` §1 |
| Runnable skeleton | `npm ci && npm run build && npm start` — SPA (login, upload, history with progress, summary) served by the API |

## M2 — Backend / tests ✔

| Required | Where |
| --- | --- |
| Working API and persistence | `src/`; Express 5 + Sequelize/SQLite; 14 endpoints (`architecture.md` §4) |
| Baseline security | scrypt hashes, hashed opaque tokens with expiry/revocation, per-request user reload, role + object-level checks, strict input parsing, parameterised SQL, sanitised errors (`architecture.md` §6, `adr/0003`) |
| Core rules implemented | Dedup (INV-1), no duplicate rows (INV-2), state machine in code + DB trigger (INV-3/4), report visibility (INV-5), fencing (INV-6), amount consistency (INV-7), error-budget policy |
| Unit + integration tests | 39 tests: `tests/unit/`, `tests/integration/` (`testing.md`) |
| Initial coverage report | `evidence/coverage-summary.md`: 97.5 % statements, 91.5 % branches (thresholds 70/60) |
| First verifiable package scenario | **ASY** worker interruption and recovery: `npm run demo:asy` → `evidence/asy-crash-recovery.md` (PASS). DBP is also already measured: `npm run bench:dbp` → `evidence/dbp-benchmark.md` |

## M3 — Final delivery (remaining)

* Full SPA: record browser with cursor paging, filters, **charts**, rejected-rows view, admin views, CSV export button.
* External integration: FX rate simulator with timeouts/retries/rate limits (`architecture.md` §8).
* Automated E2E test (Playwright).
* k6 load test at three levels + capacity estimate (`capacity.md` §5).
* Cancel for running jobs; login rate limiting; security headers via `helmet`.
* Coverage gap analysis update; final ADR updates; individual AI cases (`ai-usage.md` §3); demo script.
* Optional extension: scheduled recurring reports.
