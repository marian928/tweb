# Data Processing and Reporting Platform

Web Technologies project 2026–2027, **topic 4**. Users import CSV files of sales data. Every row is validated in a background job, and users get filterable, paginated aggregate reports and CSV exports.

Mandatory architectural packages: **ASY** (asynchronous jobs and recovery) and **DBP** (data-intensive query optimization).

| | |
| --- | --- |
| Team | _fill in: name — student id — main areas_ |
| Stack | Node.js 22 LTS (ESM JavaScript), Express 5, Sequelize 6 + SQLite (WAL), csv-parse, React 18 + Vite 6, node:test + c8 |
| Status | **M1 and M2 delivered** — see [docs/milestones.md](docs/milestones.md) |

## Quick start

```bash
npm ci
cp .env.example .env          # then set SEED_PASSWORD to a value of your choice
npm run seed                  # creates admin@, ana@, ben@example.test with SEED_PASSWORD
npm run build                 # builds the SPA into client/dist
npm start                     # API + SPA + in-process worker on http://127.0.0.1:3000
```

Sign in as `ana@example.test` (role `user`) or `admin@example.test` (role `admin`) with your `SEED_PASSWORD`, then upload a CSV. To get a sample file:

```bash
npm run generate:csv -- --rows 100000 --invalid 0.02 --out data/samples/sales-100k.csv
```

### Development mode

```bash
npm run dev:server            # API with auto-restart (port 3000)
npm run dev:client            # Vite dev server on http://localhost:5173, proxies /api to 3000
```

### Separate worker process

```bash
RUN_WORKER=false npm start    # API only
npm run worker                # one or more worker processes against the same database
```

## Tests, coverage and package experiments

```bash
npm test                      # 39 unit + integration tests (~5 s)
npm run coverage              # c8: statements/branches with thresholds 70/60 → docs/evidence/coverage-summary.md
npm run demo:asy              # ASY: 5 × 100k-row imports, worker killed with SIGKILL, recovery → docs/evidence/asy-crash-recovery.md
npm run bench:dbp             # DBP: query plans + timings, no index / naive / covering → docs/evidence/dbp-benchmark.md
```

Current results: all tests pass. Coverage is 97.5 % statements and 91.5 % branches. ASY demo verdict: PASS (no lost or duplicated rows). DBP: record pages 47× faster; aggregates 1.6–4.3× faster with covering indexes, after plain indexes had made them slower.

## API summary

| Endpoint | Who |
| --- | --- |
| `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` | everyone |
| `POST /api/imports` (body = CSV, `Content-Type: text/csv`) → 202 | user, admin |
| `GET /api/imports`, `GET /api/imports/:id`, `GET /api/imports/:id/errors` | owner (admin: all) |
| `POST /api/imports/:id/cancel` | owner, admin |
| `POST /api/imports/:id/retry` | admin |
| `GET /api/records` (cursor pagination), `GET /api/reports/summary`, `GET /api/reports/summary.csv` | owner scope (admin: all / `ownerId`) |
| `GET /api/admin/users` | admin |

Full contract: [docs/architecture.md §4](docs/architecture.md#4-rest-api).

Example with curl:

```bash
TOKEN=$(curl -s -X POST localhost:3000/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"ana@example.test","password":"<SEED_PASSWORD>"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.token')
curl -i -X POST localhost:3000/api/imports -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: text/csv' -H 'X-File-Name: sales.csv' --data-binary @data/samples/sales-100k.csv
curl -s localhost:3000/api/imports/1 -H "Authorization: Bearer $TOKEN"
curl -s 'localhost:3000/api/reports/summary?groupBy=region&sort=-revenue' -H "Authorization: Bearer $TOKEN"
```

## Documentation

| Document | Content |
| --- | --- |
| [docs/requirements.md](docs/requirements.md) | Actors, permission matrix, CSV format, workflows with acceptance criteria, invariants, partial-data policy |
| [docs/architecture.md](docs/architecture.md) | Components, data model, REST API, job state machine, worker protocol, security, external integration contract |
| [docs/adr/](docs/adr/) | 0001 async jobs (ASY), 0002 reporting queries (DBP), 0003 authentication |
| [docs/packages/](docs/packages/) | How each ASY and DBP verification is met, how to reproduce |
| [docs/testing.md](docs/testing.md) | Test plan, invariant ↔ test map, coverage, gaps and risks |
| [docs/capacity.md](docs/capacity.md) | Workload profile, service objectives, first measurements, M3 load-test plan |
| [docs/ai-usage.md](docs/ai-usage.md) | AI tools and engineering cases (individual cases to be completed by each student) |
| [docs/evidence/](docs/evidence/) | Generated evidence: coverage, ASY crash recovery, DBP benchmark |

## Repository layout

```
src/
  domain/      business rules (state machine, CSV validation, error budget), no I/O
  db/          Sequelize models, integrity triggers, reporting indexes, seeding
  services/    imports (upload/dedup/transitions), job-store (worker persistence), reports (SQL)
  worker/      worker loop + standalone entry point
  http/        Express app, auth, strict query parsing
client/        React + Vite SPA (M1 skeleton)
scripts/       data generator, seeding, ASY demo, DBP benchmark, coverage summary
tests/         unit/ and integration/ (node:test)
docs/          see table above
```
