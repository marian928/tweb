# Architecture

## 1. Overview

```mermaid
flowchart LR
  subgraph Browser
    SPA[React + Vite SPA]
  end
  subgraph Node["Node.js (Express 5)"]
    API[REST API /api]
    AUTH[Bearer auth + role checks]
    IMP[Import service<br/>stream to disk, SHA-256, dedup]
    REP[Report service<br/>keyset pages, aggregates, CSV export]
    W1[In-process worker]
  end
  W2[Standalone worker process<br/>npm run worker]
  DB[(SQLite, WAL mode<br/>jobs = persistent queue)]
  FS[(Upload directory)]
  FX[FX rate simulator — M3]

  SPA -- fetch + Bearer token --> API
  API --> AUTH --> IMP & REP
  IMP --> FS
  IMP -- import + queued job, one transaction --> DB
  REP -- parameterised SQL --> DB
  W1 & W2 -- claim / checkpoint / finish (leases) --> DB
  W1 & W2 -- stream-parse --> FS
  REP -. M3 .-> FX
```

* **Single deployable** (API + optional in-process worker) for simplicity, with the worker also runnable as a separate process. Both use the same code and the same database; this is how the crash experiment kills a worker without killing the API.
* **SQLite in WAL mode**: readers (report requests) are not blocked by the worker's writes. Writes inside one process are serialised by an async mutex and use `BEGIN IMMEDIATE`; cross-process write contention is retried (`SQLITE_BUSY`).
* **The `jobs` table is the queue** — no Redis or broker. Claiming is an atomic conditional `UPDATE`.

## 2. Code layout

| Path | Responsibility |
| --- | --- |
| `src/domain/` | Pure rules: job state machine, CSV header/row validation, import error-budget policy, API error types. No I/O. |
| `src/db/` | Sequelize models, integrity triggers, reporting indexes, user seeding. |
| `src/services/imports.js` | Upload streaming, hashing, dedup, import views, cancel/retry transitions. |
| `src/services/job-store.js` | All job persistence used by workers: claim, fenced checkpoint, finish, fail, release. |
| `src/services/reports.js` | SQL builders for records (keyset) and summaries; CSV export. |
| `src/worker/` | Worker loop (`worker.js`) and standalone entry point (`run.js`). |
| `src/http/` | Express app, auth middleware, strict query parsing. |
| `client/` | React SPA skeleton (M1), built by Vite into `client/dist` and served by Express in production. |
| `scripts/` | Data generator, seeding, ASY crash demo, DBP benchmark, coverage summary. |

## 3. Data model

```mermaid
erDiagram
  users ||--o{ tokens : has
  users ||--o{ imports : owns
  imports ||--|| jobs : "processed by"
  imports ||--o{ sales_records : produces
  imports ||--o{ row_errors : rejects
  users ||--o{ sales_records : "owns (denormalised)"

  users { int id PK
    string email UK
    string displayName
    string role "user | admin"
    bool enabled
    string passwordSalt
    string passwordHash
    string passwordParams "scrypt N,r,p" }
  tokens { int id PK
    string tokenHash UK "SHA-256 of opaque token"
    bigint expiresAt
    bigint revokedAt
    int userId FK }
  imports { int id PK
    int ownerId FK
    string fileName
    string contentHash "UK with ownerId"
    int sizeBytes
    int estimatedRows
    string storagePath }
  jobs { int id PK
    int importId FK "UK"
    string status
    int attempts
    int maxAttempts
    int processedRows "checkpoint"
    int validRows
    int invalidRows
    int totalRows
    string leaseOwner
    bigint leaseExpiresAt
    string outcomeCode
    string errorCode
    string errorMessage }
  sales_records { int id PK
    int importId FK
    int ownerId FK
    int rowNumber "UK with importId"
    string saleDate "YYYY-MM-DD"
    string region
    string category
    string product
    int quantity
    int unitPriceCents
    int amountCents }
  row_errors { int id PK
    int importId FK
    int rowNumber "UK with importId, field"
    string field
    string message }
```

Integrity constraints (beyond NOT NULL, FKs with `ON DELETE CASCADE` and the unique keys shown):

* `jobs_status_insert_check` — status must be one of the five states.
* `jobs_status_update_check` — every status change must be in the allowed transition list (section 5); `completed` additionally requires `processedRows = totalRows = validRows + invalidRows`.
* `sales_records_positive_values` — `quantity > 0`, `unitPriceCents > 0`, `amountCents = quantity × unitPriceCents`.

`ownerId` is denormalised onto `sales_records` so every report can start from an `(ownerId, …)` index without joining `imports`. It is written only by the worker, copied from the import's owner.

Reporting indexes are listed with their purpose in `src/db/indexes.js` and justified in `adr/0002-reporting-queries.md`.

## 4. REST API

All endpoints except `/health` and login require `Authorization: Bearer <token>`. JSON errors have the shape `{ "error": { "code", "message" } }`. `/api` responses carry `Cache-Control: no-store`.

| Method & path | Purpose | Success | Main errors |
| --- | --- | --- | --- |
| `POST /api/auth/login` | Exchange email + password for a 1 h bearer token | 201 `{ token, tokenType, expiresAt, user }` | 400 `invalid_login`, 401 `invalid_credentials` (uniform) |
| `POST /api/auth/logout` | Revoke the presented token | 204 | 401 |
| `GET /api/auth/me` | Current principal | 200 | 401 |
| `POST /api/imports` | Upload CSV body (`text/csv`, optional `X-File-Name`) | **202** + `Location`; **200** + `meta.duplicate=true` for a known file | 400 `empty_upload` / `invalid_csv_header`, 413, 415 |
| `GET /api/imports` | History: `status`, `sort` (`createdAt`, `-createdAt`, `fileName`, `-fileName`), `page`, `pageSize` ≤ 100, `ownerId` (admin) | 200 `{ data, page: { page, pageSize, total } }` | 400 `invalid_query`, 403 (`ownerId` by user) |
| `GET /api/imports/:id` | One import + job progress | 200 | 404 `import_not_found` (also for other users' imports) |
| `GET /api/imports/:id/errors` | Rejected rows, paginated | 200 | 404 |
| `POST /api/imports/:id/cancel` | Owner/admin cancels a queued job | 200 | 404, 409 `invalid_job_transition` |
| `POST /api/imports/:id/retry` | Admin requeues a failed job | 200 | 403, 404, 409 |
| `GET /api/records` | Records of completed imports: `region`, `category`, `dateFrom`, `dateTo`, `sort` (`saleDate`, `-saleDate`), `limit` ≤ 200, `cursor`, `ownerId` (admin) | 200 `{ data, page: { limit, nextCursor } }` | 400 `invalid_query` / `invalid_cursor`, 403 |
| `GET /api/reports/summary` | Aggregates: `groupBy` (`month`, `region`, `category`), same filters, `sort` (`key`, `revenue`, `rows`, each with `-`), `page`, `pageSize` | 200 `{ data: [{ key, rows, quantity, revenueCents }], page, meta }` | 400, 403 |
| `GET /api/reports/summary.csv` | Same report as a CSV download | 200 `text/csv` | 400, 403 |
| `GET /api/admin/users` | Accounts (no secrets) | 200 | 403 |
| `GET /health` | Liveness | 200 | — |

Query parameters are parsed strictly (`src/http/query.js`): unknown or repeated parameters, blank values, non-canonical integers and impossible dates are rejected with 400 before any database work. Sort keys map to a fixed whitelist of SQL fragments; all values are bound parameters.

## 5. Job state machine (ASY)

```mermaid
stateDiagram-v2
  [*] --> queued: upload (user)
  queued --> running: claim (worker)
  running --> running: reclaim after lease expiry (worker), attempts+1
  running --> completed: all rows processed, within error budget
  running --> failed: bad header / malformed CSV / empty / file missing / budget exceeded / attempts exhausted
  running --> queued: unexpected error, attempts left (worker)
  queued --> cancelled: cancel (owner or admin)
  failed --> queued: retry (admin only, restarts from row 0)
  completed --> [*]
  cancelled --> [*]
```

Defined once in `src/domain/job-state.js` (actions, source states, allowed actors) and mirrored as a database trigger, so neither a bug in a handler nor a manual SQL update can move a job from `failed` to `completed`.

### Worker protocol

1. **Claim** (one transaction): pick the oldest job that is `queued`, or `running` with an expired lease; set `status = running`, `leaseOwner = workerId`, `leaseExpiresAt = now + lease`, `attempts += 1` with a conditional `UPDATE … WHERE <still claimable>`. Only one worker can win. A stale job that already used all its attempts is failed as `worker_lost` instead.
2. **Process**: stream-parse the stored file; skip data rows `≤ processedRows` (the checkpoint); validate rows.
3. **Checkpoint** every 1,000 rows (one transaction): fenced `UPDATE jobs SET processedRows, validRows += , invalidRows += , leaseExpiresAt = now + lease WHERE id AND leaseOwner = me AND status = running`; if 0 rows change, the lease was lost → roll back and abandon. Then insert the chunk's records and row errors with `INSERT OR IGNORE` on their unique keys.
4. **Finish** (one transaction): apply the error-budget policy; `completed` (counters checked by trigger) or `failed` + delete the import's records.
5. **Unexpected errors** (e.g. I/O): release to `queued` keeping the checkpoint, or fail as `attempts_exhausted`.

Rationale and rejected alternatives: `adr/0001-async-import-jobs.md`.

## 6. Security design

| Concern | Decision |
| --- | --- |
| Passwords | scrypt (N = 2^15, r = 8, p = 1, 16-byte salt); parameters stored per hash so cost can be raised later. Unknown users are verified against a dummy record to keep timing uniform. |
| Sessions | Opaque 32-byte random bearer tokens; only their SHA-256 is stored; 1 h expiry; revocation on logout; user and role reloaded on every request, so disabling a user or changing a role applies immediately. |
| Transport of credentials | `Authorization` header only. No cookies, so no CSRF surface; the SPA keeps the token in memory only. |
| CORS | Not enabled. In development the Vite dev server proxies `/api` (same origin from the browser's view); in production Express serves the built SPA. Cross-origin browser calls are therefore refused by default. |
| Authorization | Role checks for privileged routes (`requireRole("admin")`), plus object-level checks in services: ownership on imports, forced `ownerId` scope on every reporting query for ordinary users. |
| Input | Strict query parser, upload media type and size limit (50 MB, streamed — never buffered), header check before acceptance, row validation in the worker, file names sanitised, storage paths never exposed. |
| SQL | Parameterised replacements everywhere; dynamic fragments only from fixed whitelists. |
| Output | Error responses carry stable codes and messages only; unexpected errors are logged by name/message and answered with `internal_error`. CSV export prefixes cells starting with `= + - @` to prevent formula injection. Headers: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Powered-By` disabled. |
| Secrets | No secrets in the repository; `.env.example` documents variables. Demo users are created only when `SEED_PASSWORD` is provided. |
| Dependencies | `npm audit --omit=dev` reports 0 vulnerabilities. Patched versions of the transitive `uuid` (via Sequelize) and `tar` (via sqlite3's installer) are pinned with `overrides` in `package.json`. Remaining moderate advisories are in dev-only tooling (c8 → glob/minimatch) and are not shipped. |

Planned for M3: login rate limiting, `helmet` defaults, CSP for the SPA.

## 7. Runtime configuration

See `.env.example`. Key values: `PORT` (3000), `SQLITE_STORAGE`, `UPLOADS_DIR`, `MAX_UPLOAD_BYTES` (50 MB), `TOKEN_TTL_MS` (1 h), `RUN_WORKER` (in-process worker on/off), `WORKER_CONCURRENCY` (2), `WORKER_CHUNK_SIZE` (1,000), `WORKER_LEASE_MS` (15 s), `WORKER_MAX_ATTEMPTS` (3).

## 8. External integration (planned for M3)

Mandatory functionality item 7 will be met with an **FX rate service** used to show reports in a currency other than EUR. Because the course allows a local simulator, the integration contract is fixed now and implemented in M3:

* `GET /rates?base=EUR&symbols=USD,RON` → `200 { base, date, rates: { USD: 1.08, RON: 4.97 } }`.
* Client timeout 2 s, at most 2 retries with backoff on 5xx/timeout, no retry on 4xx; a 429 respects `Retry-After`.
* Rates are cached per day; if the service is unavailable the report is still returned in EUR with `meta.fxUnavailable = true` (graceful degradation, never a 500).
* The simulator can be switched into `timeout`, `error`, `rate-limit` and `duplicate` modes for deterministic tests.

## 9. Deployment

Production mode is local: `npm run build` then `npm start` serves the SPA and the API on one port, with the in-process worker. A second worker can be started with `npm run worker` against the same database file. No containers or paid hosting are required.
