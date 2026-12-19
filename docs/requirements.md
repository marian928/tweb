# Requirements — Data Processing and Reporting Platform

Topic 4 of the Web Technologies project (2026–2027). Mandatory architectural packages: **ASY** (asynchronous jobs and recovery) and **DBP** (data-intensive query optimization). This document is the M1 analysis; the status column says what M2 already implements.

## 1. Goal

Users import CSV files of sales transactions, the platform validates every row, applies the valid ones and produces aggregated, filterable reports. Large files (≥ 100,000 rows) are processed in the background so no HTTP request waits for an import to finish.

## 2. Actors and roles

| Actor | Kind | Description |
| --- | --- | --- |
| **User** (`user`) | human, ordinary role | Imports their own files, follows progress, inspects rejected rows, reads reports and exports about **their own** data only. |
| **Administrator** (`admin`) | human, privileged role | Everything a user can do, plus: sees imports and reports of **all** users (optionally filtered by owner), requeues failed jobs, lists user accounts. |
| **Import worker** | system | Background process that claims queued jobs, parses and validates the file in chunks and applies valid rows. Runs in the API process or as a separate process. |
| **FX rate service** | external system (M3) | Supplies exchange rates for reports in another currency; a local simulator with an explicit contract is used (see `architecture.md` §8). |

### Permission matrix

| Operation | Endpoint | user | admin |
| --- | --- | --- | --- |
| Log in / log out / who am I | `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` | ✔ | ✔ |
| Upload a CSV | `POST /api/imports` | ✔ (owner = self) | ✔ (owner = self) |
| List / view imports | `GET /api/imports`, `GET /api/imports/:id` | own only | all; `ownerId` filter |
| View rejected rows | `GET /api/imports/:id/errors` | own only | all |
| Cancel a queued import | `POST /api/imports/:id/cancel` | own only | all |
| Requeue a failed import | `POST /api/imports/:id/retry` | ✘ (403) | ✔ |
| Browse records | `GET /api/records` | own only | all; `ownerId` filter |
| Aggregated report / CSV export | `GET /api/reports/summary[.csv]` | own only | all; `ownerId` filter |
| List user accounts | `GET /api/admin/users` | ✘ (403) | ✔ |

Rules: a user passing `ownerId` gets **403** (attempt to use a privileged capability); a user requesting another user's import gets **404** (existence is not disclosed). Role comes from the database on every request, never from the request body.

## 3. CSV format

UTF-8 (BOM tolerated), comma-separated, one header row that must be exactly:

```
date,region,category,product,quantity,unit_price
```

| Column | Rule |
| --- | --- |
| `date` | real calendar date `YYYY-MM-DD`, years 2000–2100 |
| `region`, `category`, `product` | required text, ≤ 60 characters (trimmed) |
| `quantity` | integer 1–10,000 |
| `unit_price` | positive amount, ≤ 2 decimals; stored as integer cents |

Derived: `amount = quantity × unit_price` (integer cents). Row numbers are 1-based ordinals of data rows (the header is row 0; blank lines are skipped).

## 4. Workflows and acceptance criteria

### W1 — Import a file (user)

1. The user uploads a CSV (`Content-Type: text/csv`, ≤ 50 MB).
2. The server streams it to disk while computing its SHA-256, checks the header and answers **202 Accepted** with the import, a `queued` job and `Location: /api/imports/:id` — before any row is processed.
3. A worker processes the file in chunks of 1,000 rows; the user sees `running` and a progress fraction.
4. The job ends `completed` (valid rows applied, rejected rows listed) or `failed` (reason shown, nothing applied).

Acceptance criteria:
- AC1.1 Upload of a 100,000-row file returns 202 in well under a second and the HTTP request never waits for processing. *(M2: ✔ evidence/asy-crash-recovery.md)*
- AC1.2 Wrong media type → 415; empty body → 400 `empty_upload`; wrong header → 400 `invalid_csv_header`; > limit → 413. Nothing is stored in these cases. *(M2: ✔ tests/integration/imports.test.js)*
- AC1.3 Re-uploading the same file (same owner, same content) returns 200 with the existing import and `duplicate: true`; no second job exists, also under 10 concurrent identical uploads. *(M2: ✔)*
- AC1.4 Progress is monotonic and reaches 1 only when the job is `completed`. *(M2: ✔)*

### W2 — Inspect an import (user)

1. The user opens the import history (paginated, filter by status, sort by date or name).
2. They open one import: counts of valid/invalid rows, outcome code, error message if failed.
3. They page through the rejected rows: row number, field, message.

Acceptance criteria:
- AC2.1 A user only ever sees their own imports; another user's id returns 404. *(M2: ✔)*
- AC2.2 Every rejected row has at least one error entry; `rows with errors = invalidRows`. *(M2: ✔ worker + evidence)*
- AC2.3 A failed import is never displayed as completed, and its data never appears in reports. *(M2: ✔)*

### W3 — Analyse data (user / admin)

1. The user chooses a grouping (month, region, category), optional filters (region, category, date range), sorting and page.
2. They get totals per group (rows, quantity, revenue) and can export the same report as CSV.
3. They can browse the underlying records page by page (cursor pagination, newest or oldest first).

Acceptance criteria:
- AC3.1 Report totals equal the sum of the underlying records for the same filters. *(M2: ✔ tests/integration/reports.test.js)*
- AC3.2 Walking all record pages returns every visible row exactly once, in order, in both directions. *(M2: ✔)*
- AC3.3 Invalid filters (unknown parameter, repeated parameter, bad date, out-of-range page size, forged cursor) → 400 before any query runs. *(M2: ✔)*
- AC3.4 Report queries on 100,000+ rows answer in tens of milliseconds on the reference machine (see DBP evidence). *(M2: ✔ measured; SLO verified under load in M3)*
- AC3.5 Exported CSV neutralises spreadsheet formulas (`=`, `+`, `-`, `@` prefixes). *(M2: ✔)*

### W4 — Operate the platform (admin)

1. The admin lists all imports, filters by owner and status.
2. For a `failed` job (for example `worker_lost` after repeated crashes) the admin requeues it; it restarts from scratch.
3. The admin lists user accounts.

Acceptance criteria:
- AC4.1 Requeue is allowed only for `failed` jobs (409 otherwise) and only for admins (403 for users). *(M2: ✔)*
- AC4.2 A user can cancel their own job only while it is `queued` (409 afterwards). *(M2: ✔)*

## 5. Business rules and invariants

| ID | Rule / invariant | Where it is enforced |
| --- | --- | --- |
| **INV-1** | The same uniquely identified import is never applied twice. Identity = (owner, SHA-256 of the file content). | Unique DB index `imports(ownerId, contentHash)` + transaction in the upload service; concurrency test with 10 parallel uploads. |
| **INV-2** | A data row of an import is stored at most once, even if the worker crashes and resumes. | Unique DB index `sales_records(importId, rowNumber)`; chunk insert and checkpoint update in one transaction; resume skips rows ≤ checkpoint. |
| **INV-3** | A failed job is never shown as completed. | Explicit state machine (`src/domain/job-state.js`) **and** a SQLite trigger that rejects any status change not in the allowed transition list (e.g. `failed → completed`). |
| **INV-4** | A job can only become `completed` with consistent counters (`processed = total = valid + invalid`). | SQLite trigger `jobs_status_update_check`. |
| **INV-5** | Reports and record listings only include rows of `completed` jobs. | Every reporting query joins `jobs` with `status = 'completed'`; failed jobs additionally delete their rows. |
| **INV-6** | Only the worker that holds the current lease may write a job's progress. | Fenced updates (`WHERE leaseOwner = :me AND status = 'running'`); a stale worker gets `LeaseLostError` and abandons. |
| **INV-7** | Stored amounts are consistent: `amountCents = quantity × unitPriceCents > 0`. | Row validation + SQLite trigger on insert. |

### Policy for partially invalid files (documented policy required by the topic sheet)

**Row-level rejection with a 10 % error budget.**

- Each invalid row is rejected individually and recorded with row number, field and message; valid rows are applied.
- If the share of invalid rows is **≤ 10 %**, the job completes (`outcomeCode = completed_with_rejected_rows`, or `clean` if there were none).
- If it is **> 10 %**, the file is considered systematically wrong: the job **fails** (`error_budget_exceeded`), every row already applied for it is removed in the same transaction that marks it failed, and the error list is kept so the user can fix the file.
- Structural problems fail the job immediately with no rows applied: wrong header (`invalid_header`), unparsable CSV such as an unclosed quote (`malformed_csv`), no data rows (`empty_file`), uploaded file missing (`file_missing`).
- A corrected file has a different hash, so it is a new import (INV-1 does not block it).

## 6. Non-functional requirements

| Area | Requirement |
| --- | --- |
| Volume | CSV files of ≥ 100,000 rows; ≥ 5 jobs submitted concurrently; datasets of several hundred thousand rows per user. |
| Responsiveness | Upload answers after the file is stored (not after it is processed); report endpoints are paginated. Targets in `capacity.md`. |
| Recovery | A worker killed at any point loses at most the uncommitted chunk; another worker resumes after the lease (15 s default) expires. A job interrupted more than `maxAttempts` (3) times fails with `worker_lost` instead of looping. |
| Security | scrypt password hashes with stored parameters; opaque 256-bit bearer tokens stored as SHA-256 hashes, expiring after 1 h, revocable; authorization on every request and every object; parameterised SQL; no internals in error responses. |
| Portability | Node.js 22 LTS, SQLite file database, no paid services, runs on a laptop. |
