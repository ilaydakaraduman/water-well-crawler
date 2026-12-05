# 00 — Requirements

Version **v0.2** (2026-12-04), from the professor's review. Changes from v0.1:
1. a how-it-works spec
2. three equal acquisition approaches
3. no hardcoded county or agency data; sources are discovered at run time
4. grouping by day
5. a read-only Data API

Planned with these: document archives, a data explorer, field-level provenance, and stop/resume.

## 1. Goal

The user picks a US **State** and **County** (web UI or CLI), with optional seed URLs. The system:
- discovers public sources of water-well data for that county at run time
- collects from them with three approaches (public APIs, browser navigation, file downloads), sharing the run's budget equally
- stores every record with full provenance, grouped by the day collection started
- serves the stored data through a local read-only API and a data explorer

## 2. Scope

### In scope
- **Nationwide services** named in code: USGS, Water Quality Portal, NGWMN, ArcGIS Online catalog, CISA .gov registry, Census TIGERweb (08 §1–2).
- **Run-time discovery** for any US county: ArcGIS catalog layers and files, official county and state .gov websites and their sitemaps and links, public document archives, and user seed URLs.
- **Data kinds:** wells (inventory and construction), water levels, water quality, driller reports, and documents (original files).
- Local web UI, CLI, Data API, exports, stop/resume.

### Out of scope (v0.2)
- OCR or field extraction from scanned documents.
- Getting around CAPTCHAs, logins, paywalls or access controls, and scraping that terms forbid.
- Multi-field search forms and permit portals such as Accela (future work, 08 §4).
- Multi-user deployment and remote hosting. Scheduled crawls.
- Merging or cleaning duplicates. They are only flagged.

## 3. Functional requirements

### Run control
- **FR-1** The user selects a state, then a county, from the bundled Census state/county FIPS list. Every state works the same way.
- **FR-2** A run gets a unique ID, the county, its options (approaches, seed URLs, data kinds, budget), a start time, and `collection_day` (the local calendar date it started).
- **FR-3** By default every run uses all three approaches. The user may deselect approaches. The budget is then split between the remaining ones.
- **FR-4** A run can be **stopped** and **resumed** (09 §7). A resume continues the same run without requesting any URL again. Runs left by a crash are `interrupted` and can be resumed.
- **FR-5** One run executes at a time.

### Discovery
- **FR-10** At the start of each run, the system discovers sources for the county (09 §2):
  - the county boundary (TIGERweb)
  - ArcGIS catalog items
  - official county and state websites (.gov registry)
  - their sitemaps
  - seed URLs
- **FR-11** Each discovered source is accepted or rejected by robots.txt, the government-publisher rule, and the terms check (05 §3). Rejected candidates are logged with the reason and evidence.
- **FR-12** Application code contains no host except the nationwide services, and no place-specific data except the state/county FIPS list. A test enforces this (07 §1).

### Collection
- **FR-20** Collectors are organized in three approaches with their own queues: **API**, **Browser** (Playwright) and **Download** (02 §2).
- **FR-21** The run's time (as request capacity), record, download and byte budgets are split equally between the selected approaches. Unused budget from a finished approach is shared equally by the others (09 §6).
- **FR-22** Every record is tagged with `acquisition_method` (`api`, `browser`, `download`) and its collector.
- **FR-23** Every record stores: `source_id`, `source_url`, `retrieved_at`, `acquisition_method`, `county_assignment_method` with detail and confidence, `field_sources_json` (which original field filled each common field), and `raw_ref` + `raw_locator`.
- **FR-24** Raw responses (API pages, rendered HTML, captured JSON, files) are kept on disk.
- **FR-25** Browser collectors find public document archives (Laserfiche WebLink in v0.2) and download well reports as original files, creating document and driller-report rows.
- **FR-26** Duplicates are kept across approaches, sources and runs. Likely duplicates are flagged per run and per day + county (03 §6).

### Crawl behaviour (05)
- **FR-30** robots.txt for every origin, including `Crawl-delay`.
- **FR-31** Terms: nationwide services are desk-reviewed. Discovered sources follow the automatic rule in 05 §3.2: government publisher or seed, and no prohibiting terms page found.
- **FR-32** Per-host rate limiting, fair queueing across approaches, retries with backoff.
- **FR-33** No normalized URL is requested twice in a run, across all approaches and across stop/resume.
- **FR-34** No CAPTCHA solving, no login bypass, no logins to discovered sites.
- **FR-35** Secrets come only from `.env` and are never logged or exported.

### Storage and grouping
- **FR-40** Runs are stored under `data/runs/<YYYY-MM-DD>/<runId>/`, with `YYYY-MM-DD` being `collection_day`.
- **FR-41** All runs of one day for one state and county can be viewed and exported together.

### Data API and UI (04, 10)
- **FR-50** A read-only HTTP API on localhost serves:
  - days, records by day and across days
  - runs and their records
  - single records
  - stored files
  
  It supports the filters (day or range, state, county, source, acquisition method, data kind, free text), paging (`limit`, `offset`, `total`, `next_offset`), and JSON or CSV.
- **FR-51** The web UI has:
  - the new crawl page (approaches, seeds)
  - the live run page (discovery, three approach panels, stop/resume)
  - history grouped by day, with runs inside each day
  - the day view
  - the data explorer, which opens PDFs and images
  - the API reference page
- **FR-52** The CLI offers the same actions (04 §5).

### Logging (06)
- **FR-60** Each run produces a log and summary covering:
  - discovery decisions
  - collectors and sources per approach
  - pages visited and records per kind
  - skips and failures with reasons
  - budget use per approach
  - sessions (stop/resume)
  - duration

## 4. Non-functional requirements

- **NFR-1 Politeness:** at most 1 request per 2 s per host and 1 in flight per host by default.
- **NFR-2 Robustness:** one collector or source failing never fails the run.
- **NFR-3 Traceability:** every record and every exported or API row can be traced to its raw file, its location in it, and its request URL.
- **NFR-4 Security:**
  - bind to `127.0.0.1`
  - the Data API is read-only and checks the `Host` header
  - secrets are redacted
  - `.env` is git-ignored
- **NFR-5 Generality:** adding a county or state needs no code. Adding a platform type means one collector, detected by content.
- **NFR-6 Performance:** default run budget of 90 min. Discovery is capped at 5 min.
- **NFR-7 Fairness:** no approach gets less than its equal share of budget and request slots.
- **NFR-8 Platform:** Windows 11, macOS, Linux. Node 24.
- **NFR-9 Privacy:** personal names, phone numbers, emails and street addresses are removed from records, exports and Data API record output by default (03 §4). Raw files and documents stay local.

## 5. Configuration (`.env`, see `.env.example`)

| Key | Default | Purpose |
|---|---|---|
| `CRAWLER_CONTACT_EMAIL` | unset | Added to the User-Agent only if set |
| `USGS_API_KEY` | unset | Only relevant if the USGS API becomes allowed |
| `DATA_DIR` | `./data` | Database, day folders, cache, logs |
| `PORT` | `3000` | Web server and Data API |
| `TZ` | system | Time zone for `collection_day` |
| `RUN_MAX_DURATION_MS`, `RUN_MAX_RECORDS`, `RUN_MAX_DOWNLOADS`, `RUN_MAX_BYTES` | 90 min, 600,000, 900, 6 GiB | Run budget, split equally between approaches |
| `RUN_MAX_INFLIGHT` | `6` | Global in-flight requests, split between approaches |
| `DISCOVERY_MAX_MS`, `DISCOVERY_MAX_REQUESTS` | 5 min, 300 | Discovery cap |
| `DISCOVERY_MAX_SITES`, `DISCOVERY_MAX_STATE_SITES` | 8, 5 | Websites explored |
| `DISCOVERY_USE_HUB` | `false` | ArcGIS Hub search (60 s crawl delay) |
| `BROWSER_MAX_PAGES_PER_SITE`, `BROWSER_MAX_DEPTH`, `ARCHIVE_MAX_FOLDERS` | 60, 3, 200 | Per-site caps |
| `MAX_FILE_BYTES` | 200 MiB | Per-file cap |
| `EXPORT_PERSONAL_INFO` | `false` | NFR-9 |
| `LOG_LEVEL` | `info` | |

`NC_ACCELA_MECK_USERNAME`/`_PASSWORD` are removed.

## 6. Acceptance criteria (system level)

1. **Mecklenburg run:** `wellcrawl crawl --state NC --county Mecklenburg` runs discovery and all three approaches. Each approach ends with records or a logged reason. Every record has `source_url`, `retrieved_at`, `acquisition_method`, a county assignment method and `field_sources_json`.
2. **Any county:** the same command for a county in any other state (e.g. Franklin, OH) works with no code change.
3. **Host check:** the test fails if any non-nationwide host or county-specific literal is added under `src/`.
4. **Stop and resume:** stopping and resuming a run gives the same totals as an uninterrupted run, with no URL twice in `page_visits`.
5. **Day grouping:** two runs on the same day for the same county appear together in the history day group and the day view, and can be exported together.
6. **Data API:** every filter, paging (`total`, `next_offset`) and CSV output work. Non-GET methods get `405`.
7. **No secrets:** grepping the database, logs, exports and Data API output for any configured secret finds nothing. Personal fields don't appear in record outputs.
