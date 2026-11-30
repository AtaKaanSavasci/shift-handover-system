# Project status — November 30, 2026

Every automated check passes on
[`a857d47`](https://github.com/AtaKaanSavasci/shift-handover-system/tree/a857d47),
plus one test fix described below: **165 tests** (61 unit, 29 integration, 75 browser),
a clean type check and **0 known dependency vulnerabilities**. Backend line coverage is
**99.2 %** and branch coverage is **93.6 %**. Local API reads take 1.4–10.6 ms (median).

The app is ready for a public demo. The main gaps are features (editing records, ending
sessions on every device, handover notes), the AI assistant's untested answer quality,
and operational basics for real customers (error tracking, backups, photo storage).

## Results

| Check | Result |
| --- | --- |
| Type check (API, frontend, tools) | Pass |
| Unit tests (`npm test`) | 61 / 61 pass |
| Integration tests (PostgreSQL) | 29 / 29 pass |
| Browser tests (Chromium, 16 specs, each run alone as in CI) | 75 / 75 pass after the contrast-test fix |
| `npm audit` (all and production dependencies) | 0 vulnerabilities |
| Database migrations (11) vs. Prisma schema | No drift (empty diff) |
| GitHub Actions on `a857d47` | checks, integration, e2e and docker all green |

### Browser specs

| Spec | Tests | Spec | Tests |
| --- | --- | --- | --- |
| ai | 9 | registration | 2 |
| dashboard | 4 | review | 8 |
| feedback | 9 | security | 1 |
| mobile-layout | 5 | static-delivery | 1 |
| modern-ui | 5 | theme | 4 |
| operations | 1 | usability | 2 |
| progress-notes | 4 | work-details | 4 |
| react-frontend | 4 | workspace | 12 |

### Fixed during this review

The workspace test "visible text meets WCAG AA contrast" failed on every local run in
the dark theme (navigation label 4.33:1, sign-out button 2.47:1) and passed in CI.
It switched themes and measured immediately, so it read colors that were still
mid-transition. It now waits until animations finish and passed 5 of 5 repeats.
The settled colors already met AA, so no product change was needed.

### Coverage (unit + integration, backend `src/`)

| | Lines | Branches | Functions |
| --- | --- | --- | --- |
| All loaded files | 99.16 % | 93.58 % | 96.18 % |

Lowest files: `config.ts` 83 % lines (environment helpers the tests do not read),
`database.ts` 71 % branches, `units.ts` 86 % branches, `admin.ts` 86 % branches.
Not loaded by tests: `index.ts` (server startup and demo reset timer) and
`demo/cli.ts`. Frontend code is covered only by browser tests; no line coverage is
measured for it.

## Performance (local)

Demo database: 100 days of history, 331 records, 303 shifts, 11 MB. Server and
PostgreSQL 17 on the same Windows machine, 40 sequential requests after 5 warm-ups,
signed in as manager.

| Endpoint | Response | Median | p95 |
| --- | --- | --- | --- |
| `GET /operations/summary` | 13.4 KB | 10.6 ms | 12.8 ms |
| `GET /operations/summary` unchanged (`If-None-Match`) | 304, empty | 1.7 ms | 2.6 ms |
| `GET /operations/entries?view=open` | 5.2 KB | 3.6 ms | 5.3 ms |
| `GET /operations/entries?view=history` | 10.5 KB | 4.2 ms | 5.8 ms |
| `GET /operations/entries?view=all&q=vana` (search) | 12.7 KB | 3.4 ms | 4.6 ms |
| `GET /shifts?scope=all` | 5.0 KB | 1.9 ms | 3.2 ms |
| `GET /shifts/current` | 21 B | 1.4 ms | 1.9 ms |
| `GET /operations/analytics?days=30` | 2.4 KB | 9.5 ms | 13.7 ms |
| `GET /operations/analytics?days=90` | 5.0 KB | 9.5 ms | 12.5 ms |
| `GET /admin/users` | 1.1 KB | 1.6 ms | 2.9 ms |
| `GET /admin/audit` | 45 B | 1.9 ms | 3.0 ms |

On the hosted demo, the network dominates. Render (Ohio) and Neon (us-east-2) are
in the same region, so each query adds about 1 ms. A visitor in Türkiye adds about
120–150 ms per request. A free Render instance that has gone to sleep takes 30–60 s to
answer the first request.

### Frontend bundle

| File | Raw | gzip | Brotli |
| --- | --- | --- | --- |
| `app.js` | 386 KB | 114 KB | 107 KB |
| `index.css` | 66 KB | 14 KB | 13 KB |
| `photo-upload.js`, `theme.js` | < 1 KB each | | |

## What is not covered

- **AI answer quality.** The AI tests use a fake model. They check the request
  shape, schema validation, evidence links and error handling, but not whether real
  model answers are correct. There is no evaluation set of plant questions with
  expected answers.
- **Live site.** This report measures a local build, not the Render deployment.
- **Load.** No concurrency test was run in this review. The
  [November 5 report](2026-11-05-backend-performance.md) has the last one.
- **Other browsers.** Browser tests run only in Chromium, not Firefox or Safari.

## Readiness

| Area | Status | Notes |
| --- | --- | --- |
| Public demo | Ready | One-click roles, daily reset, Render blueprint, health check |
| Security basics | Good | scrypt password hashing, rate limits, session revocation, CSP, no-store, audit log |
| Data model | Good | Indexed queries, case-insensitive emails, trigram search, no drift |
| Features for a real plant | Partial | No editing or reopening records, no handover note at shift end |
| Operations for paying customers | Missing | No error tracking, no uptime alerts, no backup/restore drill, photos stored in PostgreSQL |
| Developer experience | Partial | No OpenAPI document; mixed error codes and Turkish error text |

## Recommended next steps

1. Edit and reopen records, add photos later; audit each change.
2. "Sign out on all devices" (`tokenVersion` already exists).
3. A handover note when ending a shift.
4. An AI evaluation set: 20–30 plant questions with expected units, records and
   refusals, run against the real model before each prompt or model change.
5. Error tracking (e.g. Sentry) and an uptime check on `/healthz`.
6. OpenAPI document and consistent error codes.
