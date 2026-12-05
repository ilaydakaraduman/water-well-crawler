# Water Well Crawler — Specification Set

Status: **v0.2 draft** · 2026-12-04 · Owner: nkaradum@charlotte.edu

v0.2 adds the professor's five requirements to the v0.1 specs:
1. a how-it-works document
2. three equal acquisition approaches
3. no hardcoded county or agency data
4. grouping by day
5. a read-only Data API

It also plans document archives, a data explorer, field-level provenance and stop/resume. **None of v0.2 is implemented yet.** The code is still the v0.1 demo (Phases 0–4, NC/Mecklenburg). The code changes are listed at the end of this file.

## Documents

| # | File | Covers |
|---|------|--------|
| 00 | [00-requirements.md](00-requirements.md) | Goals, scope, FR/NFR, configuration, acceptance |
| 01 | [01-architecture.md](01-architecture.md) | Components, run lifecycle, folder layout, concurrency |
| 02 | [02-approaches-and-collectors.md](02-approaches-and-collectors.md) | Approaches, collectors, discovered sources, work items, contracts, field vocabulary (replaces the state adapter interface) |
| 03 | [03-data-model.md](03-data-model.md) | Day folders, provenance, county assignment, field sources, schema v2, duplicate flags, exports |
| 04 | [04-web-interface.md](04-web-interface.md) | Pages (history by day, day view, explorer, API page), run-control API, SSE, CLI |
| 05 | [05-crawl-rules.md](05-crawl-rules.md) | robots.txt, terms and host decisions, fairness, URL dedup, browser, budgets |
| 06 | [06-logging.md](06-logging.md) | Event log, summary per approach, process log, redaction |
| 07 | [07-testing-plan.md](07-testing-plan.md) | Host check, budget and resume tests, synthetic fixtures, live smoke test |
| 08 | [08-source-catalog.md](08-source-catalog.md) | Nationwide services allowed in code, discovery services, Mecklenburg validation targets, v0.1 Phase 0 history |
| 09 | [09-how-it-works.md](09-how-it-works.md) | Step by step for every collector: requests, order, method, what is stored |
| 10 | [10-data-api.md](10-data-api.md) | Read-only Data API: endpoints, filters, paging, JSON/CSV |

## Decisions

### From the v0.2 Q&A (2026-12-04)

| Topic | Decision |
|---|---|
| 09 scope | Describes the target design, with a short "Today" note per collector |
| Terms for discovered sites | Government domains (`.gov`, state and local `.us`) and government ArcGIS orgs are allowed automatically, if robots.txt allows them and no terms page prohibits automated access. Other domains only as user seed URLs (05 §3.2) |
| Budget leftovers | Each approach gets an equal share. When one finishes, its unused budget is split equally among the others. No approach gets less than its share (09 §6) |
| Existing data | Start fresh. `data/` is renamed to `data-v1/` untouched, and v0.2 starts with an empty database |

### Interpretations made while writing (please confirm or correct)

| Topic | What the specs say | Why |
|---|---|---|
| "Split the run's time equally" | Approaches run **at the same time** for the whole window. Time is split as request capacity: equal in-flight slots, plus round-robin per host | Running them one after another (30 min each) would make runs three times longer and leave hosts idle. Equal slots give the same fairness |
| "Never crawl the same URL twice" vs. duplicates across approaches | Kept strict: a URL is requested once per run whatever the approach. Discovery fetches only robots.txt, sitemaps, terms pages and catalog APIs. HTML pages go to the browser, files to downloads. Duplicates across approaches come from *different* URLs with the same data | Keeps the existing rule without creating fake duplicates from the same bytes |
| Wikidata | Not used: robots.txt disallows its search and SPARQL paths (checked 2026-12-04) | Rule kept. The .gov registry and ArcGIS catalog do the website discovery |
| WQP | Moved to the **download** approach (it serves whole CSV/zip files) | Gives each approach a nationwide collector of its own besides discovery |
| Personal data in documents | Driller reports and permits can name owners. They are viewable on localhost and flagged, and left out of exports unless `--with-documents` and `EXPORT_PERSONAL_INFO=true` | Keeps "no personal data in exports" without hiding the documents from the local user |
| Document archives | v0.2 supports Laserfiche WebLink, detected by page content. Accela and other portals stay future work | Accela needs multi-field forms, and a generic version isn't realistic yet |

### Unchanged from v0.1

- SQLite + raw files on disk; no OCR.
- Express + static pages + vanilla JS + SSE.
- Blocked sources are skipped and logged, never circumvented.
- Duplicates are kept and flagged, not merged.
- Server bound to `127.0.0.1`; one run at a time.

## Implementation phases (v0.2)

| Phase | Deliverable | Exit criteria |
|---|---|---|
| 0b | Spikes: TIGERweb geojson query, ArcGIS search syntax and org info, .gov registry matching for 3 counties, Esri terms review, one Laserfiche WebLink archive found through discovery | Notes added to 08 §2 and §4 |
| 6 | Storage v2: archive `data/` → `data-v1/`, schema v2, day folders, sessions, work items, sink with provenance, county check, field sources, personal-field removal | Unit tests in 07 §1 for store, day grouping and personal data |
| 7 | Approach framework: planner, budget manager, per-approach schedulers, fair per-host queue, hand-offs, stop/resume | Integration tests for budget fairness and stop/resume pass on fake collectors |
| 8 | Discovery D1–D6, host gate, terms gate | Discovery fixtures pass; the host check passes |
| 9 | Collectors: move the national ones; `arcgis.layers`, `arcgis.files`, `web.files`; Playwright `web.browser` and `web.archive`; remove `src/sources/states/nc` | Collector and conformance tests pass; full offline run passes |
| 10 | Data API, history by day, day view, explorer, API page, CLI updates | API and UI tests in 07 §5 pass |
| 11 | Live validation for Mecklenburg, Wake, Franklin OH; update 08 and 09 with what was found | Smoke test report; every approach has records or reasons |

## Code changes (v0.1 → v0.2)

**Removed**
- `src/sources/states/nc/index.ts`: every NC and Mecklenburg collector (GWMB network, quality map layers, GW-1 placeholder, PrivateWells).
- `src/sources/registry.ts` (the state adapter registry) and the `StateAdapter` type.
- `NC_ACCELA_*` from the specs and config.
- v0.1 run endpoints `/api/runs/:id/records` and `/documents/:docId`, replaced by the Data API.

**Moved or changed**
- **`src/sources/national/*` → `src/collectors/api/` and `download/`:**
  - USGS and NGWMN become API collectors; NGWMN gets one work item per well
  - WQP becomes a download collector with `zip=yes`
  - USGS `construction_date` is converted to an ISO date
- **`src/sources/shared/arcgis.ts`** → `collectors/shared/arcgisRest.ts`: generic layer info, classification, county filters by field or polygon, cursors.
- **`src/core/types.ts`:** new types from 02 §3 (approach, collector, work item, discovered source, county assignment, provenance).
- **`src/core/http.ts`:** host gate (replaces per-source host lists), budget check, fair per-host queue by approach, cache hits that don't re-emit records, visited set restored on resume, approach in `page_visits`, raw path `raw/<approach>/<sourceKey>/`.
- **`src/core/runner.ts`:** rewritten around discovery → planner → three schedulers → matcher. Sessions, stop/resume, `interrupted` on startup. Folder `data/runs/<day>/<runId>/`.
- **`src/core/matching.ts`:** across approaches, same-SHA-256 rule, run and day scopes.
- **`src/core/summary.ts`:** discovery, approaches, budgets, sessions (06 §3).
- **`src/core/log.ts`:** new events and fields. Process log `data/logs/app-YYYY-MM-DD.jsonl`.
- **`src/store/db.ts`:** schema v2 (03): new tables `run_sessions`, `discovered_sources`, `work_items`, `run_collectors`; shared provenance and county columns on every record table; unique keys for idempotent resume.
- **`src/store/sink.ts`:** requires `fieldSources` and county assignment, checks the county, removes personal fields by vocabulary and pattern, builds `search_text`.
- **`src/export/exporter.ts`:** built on `DataQueryService`. Run, day + county, or range. Layout `<method>/<source>/`.
- **`src/config.ts`, `.env.example`:** new budget, discovery, browser and TZ settings (00 §5).
- **`src/web/server.ts`:** run-control changes (stop/resume, approaches, seeds); mounts the Data API with the `Host` check and GET-only.
- **`src/web/public/`:**
  - `index.html`: approaches, seeds, budgets
  - `run.html`: discovery panel, three approach panels, stop/resume
  - `runs.html` → `history.html`, grouped by day
  - new `day.html`, `explore.html`, `api.html`
- **`src/cli/index.ts`:** `--approaches`, `--seed`, budgets, `runs stop|resume`, `days`, export filters, exit code 4 = stopped.

**New**
- `src/geo/boundary.ts`, `src/geo/pip.ts`.
- `src/discovery/*` (D1–D6).
- `src/core/{hosts,terms,budget,scheduler,planner,browser}.ts`.
- `src/collectors/api/arcgisLayers.ts`, `download/{arcgisFiles,webFiles}.ts`, `browser/{webBrowser,webArchive}.ts`.
- `src/collectors/shared/{vocab,tables,files,docClassify}.ts`.
- `src/data/query.ts`, `src/web/dataApi.ts`.
- Tests: `test/no-hardcoded-hosts.test.ts`, budget, scheduler, resume, discovery, collector fixtures (synthetic), Data API, Playwright end-to-end.
- **Dependencies (as built):** `playwright` (plus a Chromium download, about 150 MB) and `fflate`. XLSX is read by a small built-in reader on `fflate`, and sitemaps and WebLink pages by regular expressions, so no Excel library, `yauzl` or `fast-xml-parser` was needed. The Playwright engine lives in `src/core/browser-engine.ts`, so `src/collectors/**` keeps no side channels (02 §6 rule 7).

**Data**
- Rename `data/` → `data-v1/` before the first v0.2 run. This is a rename, not a delete. `.gitignore` gets `data-v1/`.

## Running it

```
npm install && npx playwright install chromium-headless-shell
npm run cli -- crawl --state NC --county Wake --max-minutes 45      # any state/county
npm run cli -- days                                               # history by day
npm run serve                                                     # http://127.0.0.1:3000 (localhost only)
curl "http://127.0.0.1:3000/api/data/v1/days"
curl "http://127.0.0.1:3000/api/data/v1/days/2026-12-05/records?state=NC&county=Wake&kind=wells&acquisition_method=api&limit=50"
curl "http://127.0.0.1:3000/api/data/v1/records?from=2026-12-01&to=2026-12-31&state=NC&county=Mecklenburg&kind=water_quality&format=csv" -o quality.csv
npm run cli -- export --day 2026-12-05 --state NC --county Mecklenburg --format csv
```

Validation results are in 09 §8.
