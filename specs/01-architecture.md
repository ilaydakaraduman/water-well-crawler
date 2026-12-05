# 01 — Architecture

v0.2: discovery and three approaches replace the state adapters. Work items make budgets, fairness and stop/resume possible. The read-only Data API sits beside the run-control API.

## 1. Overview

```
   Web UI (static HTML + vanilla JS, SSE)          CLI (parseArgs)
        │ run control            │ read data           │
        ▼                        ▼                     ▼
   /api/runs ───────────► RunService ◄──────────── wellcrawl
   /api/data/v1 ─► DataQueryService (read-only) ◄── wellcrawl export / days
                               │
                               ▼
   ┌──────────────────────────── Runner ────────────────────────────┐
   │ 1 Discovery ─► 2 Planner ─► 3 Approach schedulers ─► 4 Matcher │
   │   (D1–D6)        work_items    api │ browser │ download  summary │
   └───────┬──────────────┬───────────────┬─────────────────────────┘
           │              │               │
           ▼              ▼               ▼
      HostGate +     BudgetManager    Collectors (src/collectors/<approach>/*)
      TermsGate      (equal shares,        │ CollectorContext only
           │          leftovers)           ▼
           └──────────► PoliteHttp ── BrowserPool (Playwright)
                        robots · visited set · fair per-host queue · retries · raw store
                               │
                               ▼
                 Store (node:sqlite, WAL) + files under data/runs/<day>/<runId>/
```

**Key rule:** collectors never touch the network, the disk or `process.env` directly. Everything goes through `CollectorContext`, so the crawl rules (05), budgets and provenance are enforced in one place.

## 2. Tech stack

| Concern | Choice | Status |
|---|---|---|
| Runtime | Node 24, TypeScript run through type stripping, `tsc --noEmit` for typecheck | as v0.1 |
| HTTP | Built-in `fetch` | as v0.1 |
| Browser | `playwright` (Chromium), launched only when needed | **new dependency** |
| robots.txt | `robots-parser` | as v0.1 |
| CSV | `csv-parse`, `csv-stringify` | as v0.1 |
| Excel | Minimal built-in XLSX reader (`collectors/shared/tabular.ts`, first sheet, shared and inline strings) on top of `fflate` | built in Phase 9; no Excel library |
| Zip reading | `fflate` (`unzipSync` with an expansion cap) | **new** |
| Sitemaps / XML | `fast-xml-parser` | **new** |
| Point in polygon | Small ray-casting code in `src/geo/` | own code |
| DB | `node:sqlite`, WAL | as v0.1 |
| Web | Express 4, static pages, SSE | as v0.1 |
| Zip export | `archiver` | as v0.1 |
| Tests | `node:test`, local fixture server, Playwright | Playwright new |

## 3. Components

| Component | Responsibility |
|---|---|
| `geo/counties` | Bundled state/county FIPS list (the only reference data). Resolves user input to a `CountyRef` |
| `geo/boundary` | Gets the county polygon from TIGERweb (through `PoliteHttp`), caches it under `data/cache/geo/`, provides `inCounty()` |
| `discovery/*` | Steps D1–D6 (09 §2). Writes `discovered_sources` |
| `core/terms` (`TermsGate`) | Government-publisher rule, seed rule, terms-page scan (05 §3.2) |
| `core/hosts` (`HostGate`) | Allows nationwide hosts and hosts accepted for the run (05 §3.3) |
| `core/planner` | Turns national collectors and accepted sources into `work_items`; accepts hand-offs |
| `core/budget` (`BudgetManager`) | Equal shares, waiting, leftover redistribution, deadline (09 §6) |
| `core/scheduler` | One worker pool per approach, sized by its share of `RUN_MAX_INFLIGHT`; takes work items, runs collectors, saves cursors |
| `core/http` (`PoliteHttp`) | URL normalization → visited set → robots → host gate → budget → fair per-host queue → fetch with retries → raw store → `page_visits` |
| `core/browser` (`BrowserPool`) | One Chromium per run, one context per site, gated `goto`, form submission, download capture, CAPTCHA and login detection |
| `core/runner` | Lifecycle (§4), stop/resume, sessions |
| `collectors/{api,browser,download}/*` | Collectors from 02 §2 |
| `collectors/shared` | Field vocabulary, ArcGIS REST paging, table and file parsers, document classifier |
| `store/*` | Schema v2, record sink (provenance, county check, personal-field removal), queries |
| `core/matching` | Duplicate flags for run and day scopes |
| `data/query` (`DataQueryService`) | Filtered, paged, read-only queries used by the Data API, explorer, exports and CLI |
| `export/*` | CSV zip and JSON over `DataQueryService` |
| `web/*` | Run-control API, Data API (`/api/data/v1`), pages (04 §2) |

## 4. Run lifecycle

1. **Create:** validate the input, resolve the county, compute `collection_day`, create the folder `data/runs/<day>/<runId>/`, insert `runs` (`queued`) and the first `run_sessions` row.
2. **Discover:** D1–D6 within the discovery cap. Write `discovered_sources` (accepted and rejected).
3. **Plan:** create work items for the national collectors and for each accepted discovered source. Compute the budget shares for the selected approaches.
4. **Collect:** each approach scheduler runs its work items through collectors, in parallel with the other approaches. Hand-offs add work items. Budget waiting and redistribution follow 09 §6.
5. **Finish collecting:** when all queues are empty, or at the deadline, or on stop. Work items still pending stay `pending`.
6. **Post-process:** matcher for the run scope, then the day scope for this day and county.
7. **Finalize:**
   - **Status:** `completed`, `completed_with_errors`, `failed` (no records and every collector failed), or `stopped`.
   - **Files:** write `summary.json` and `summary.md`.
   - **Session:** close the session.

On startup, a run left as `running` or `stopping` is marked `interrupted`, and its open session gets `end_reason = crashed`.

**Resume** goes back to step 4:
1. open a new session
2. reload the visited set and the budget use
3. reset `running` work items to `pending`, keeping their cursors

## 5. Folder layout (v0.2 target)

```
water-crawler/
  specs/
  src/
    config.ts
    geo/            counties.ts, counties.json (FIPS list only), boundary.ts, pip.ts
    core/           types, url, http, robots, hosts, terms, budget, scheduler, planner, browser, runner, log, matching, summary
    discovery/      tigerweb.ts, arcgisCatalog.ts, dotgovRegistry.ts, seeds.ts, sitemaps.ts, termsCheck.ts
    collectors/
      registry.ts
      api/          usgsOgc.ts, usgsWaterServices.ts, ngwmn.ts, arcgisLayers.ts
      download/     wqp.ts, arcgisFiles.ts, webFiles.ts
      browser/      webBrowser.ts, webArchive.ts (Laserfiche WebLink detection + navigation)
      shared/       vocab.ts, arcgisRest.ts, tables.ts, files.ts (csv/xlsx/geojson/zip), docClassify.ts, parse.ts
    store/          db.ts (schema v2), sink.ts, queries.ts
    data/           query.ts (DataQueryService)
    export/         exporter.ts
    web/            server.ts, dataApi.ts, public/ (index, run, history, day, explore, api, log pages + JS/CSS)
    cli/            index.ts
  test/             unit, collectors (fixtures), integration, no-hardcoded-hosts.test.ts
  data/             runtime data for v0.2 (git-ignored)
  data-v1/          v0.1 archive, untouched (git-ignored)
```

`src/sources/` (v0.1) is removed. Its national collectors move to `src/collectors/`, and `src/sources/states/nc/` is deleted.

## 6. Concurrency model

- The three approaches run in parallel. Each has a worker pool of `RUN_MAX_INFLIGHT / n` slots (2 each by default), and slots are re-split when an approach finishes.
- Each work item runs its requests one after another. Several work items of one approach can run at once, up to its slots.
- The per-host limiter is run-wide, with round-robin across approaches (05 §4). The visited set is run-wide.
- Browser work items run one site at a time per slot, with one context per site.

## 7. Error handling

- **Typed errors:** `RobotsDisallowedError`, `HostRefusedError`, `TermsBlockedError`, `CaptchaError`, `LoginRequiredError`, `BlockedError`, `HttpError`, `ParseError`, `BudgetExhausted` (internal, makes the approach wait), `StopRequested`.
- **Bad record:** a parse error on one record or row → warning, count it as rejected, continue.
- **Bad site:** a CAPTCHA, login or block → stop that work item or site with its reason. Other work items continue.
- **Uncaught collector error:** that work item fails. The approach and the run continue.
