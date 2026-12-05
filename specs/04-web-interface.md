# 04 — Web Interface & CLI

v0.2 changes:
- the new crawl page has approaches, seed URLs and budgets
- the run page shows approach panels, discovery and stop/resume
- history is grouped by day, and there is a day view
- new data explorer and API pages
- the read-only Data API (10)

## 1. Server

- Express on `127.0.0.1:${PORT:-3000}`. Static HTML pages + vanilla JS modules in `src/web/public/`, with no build step.
- Live updates over Server-Sent Events, with replay through `Last-Event-ID`.
- The UI and CLI share the run service, so they behave the same.
- **Mutations** (`/api/runs` POSTs) require a same-origin `Origin` header and a JSON content type.
- **The Data API** (`/api/data/v1`) is read-only and checks the `Host` header (10 §1).

## 2. Pages

### 2.1 `/`: New crawl
- **State and County** dropdowns, filled from the bundled FIPS list. Every state gets the same treatment, because there are no state adapters any more.
- **Approaches:** three checkboxes, **Public API**, **Browser navigation** and **File downloads**, all checked by default. Unchecking one gives its share to the others, and the page shows the resulting shares.
- **Seed URLs (optional):** a textarea with one URL per line. Each line is checked as a URL and shows its guessed kind (page, file, ArcGIS service).
- **Advanced** (collapsed):
  - run budget: duration, records, downloads and bytes, with defaults from `.env`
  - data kinds
  - "Download documents" (on by default)
- **What will happen:** the nationwide services by approach, and a note that county and state sources are discovered when the run starts.
- **Start crawl** → `POST /api/runs` → redirect to `/runs/:id`.

### 2.2 `/runs/:id`: Run detail (live)
- **Header:**
  - county, state, collection day and status
  - active time and the stop/resume history
  - **Stop** while running; **Resume** when `stopped` or `interrupted`
- **Discovery panel:**
  - the steps D1–D6 with their status
  - a table of discovered sources: kind, title, host, found by, approach, terms decision, score
  - rejected sources show their reason (`NOT_GOVERNMENT`, `TERMS_PROHIBITED`, `ROBOTS_DISALLOWED`, `NOT_RELEVANT`) and evidence
- **Three approach panels** (API, Browser, Downloads), side by side at 1280 px and stacked at 768 px. Each shows:
  - budget bars for records, downloads and bytes (used / share), plus request slots in use
  - status (`running`, `waiting_budget`, `done`, `truncated`)
  - collector rows, with sources and work items appearing as discovery and hand-offs add them: status, current phase, counters, reason and manual link
- **Results:** a link to the data explorer pre-filtered to this run, plus a compact count table by approach × kind.
- **Export:** CSV (zip) and JSON for the run. Link to the log.

### 2.3 `/history`: Run history, grouped by day
- **Days:** a list of collection days, newest first, each a collapsible section with its date and totals.
- **Inside a day:** one group per state + county, with a link to its day view (§2.4), then the runs, each with start time, status, duration, records per approach, and links to the run, its log and its explorer view.
- **Filters:** date range, state, county, status.
- **Data source:** `GET /api/data/v1/days` and `/days/:day`.

### 2.4 `/days/:day/:state/:county`: Day view
- **Purpose:** shows every run of that day for that county together.
- **Runs:** a table of the runs, with combined totals by approach × kind and by source.
- **Duplicates:** day-scope duplicate flags (03 §6), counted by confidence, with a link to the explorer filtered to flagged wells.
- **Export:** CSV and JSON for the whole day and county.

### 2.5 `/runs/:id/log`: Run log
- `summary.md` at the top, then the event table from `log_events`.
- Filter by level, approach, collector and source, auto-tailing while the run is active.
- Download links for `log.jsonl` and `summary.json`.

### 2.6 `/explore`: Data explorer
- **Filters** (every filter from 10 §2): day or date range, state, county, kind, source (with autocomplete from the data), approach, county assignment, confidence and free text. Filters are kept in the URL query string, so a view can be bookmarked.
- **Results table:**
  - paged with limit and offset, showing "rows X–Y of total" and next/previous
  - the columns change with the kind
  - every row shows its source, approach and county assignment
- **Record detail drawer:**
  - all fields, with the original field name next to each value (from `field_sources`)
  - provenance (URL, retrieval time, raw file + locator) and county assignment detail
  - duplicate flags with links to the other records, and linked documents
- **Documents:**
  - PDF and image files open in an inline viewer (an `<iframe>` or `<img>` on `/files/:id/content`), with an "open in new tab" link
  - documents flagged `may_contain_personal_info` show a notice that the file may include personal information and stays on this computer
- **API box:** the exact Data API URL for the current view, with **Copy**, **Open JSON** and **Open CSV**.

### 2.7 `/api`: Data API reference
- Endpoints and filters rendered from `GET /api/data/v1/meta`.
- Clickable examples that use the latest collection day and county in the database.

## 3. Run-control API (JSON)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/states`, `/api/states/:code/counties` | Reference lists |
| GET | `/api/collectors` | Collectors by approach, and the nationwide services |
| POST | `/api/runs` | Body `{state, county, approaches?, seedUrls?, dataKinds?, budget?, downloadDocuments?}` → `201 {id, status}` |
| GET | `/api/runs/:id` | Run, sessions, budgets, collectors, discovered sources |
| POST | `/api/runs/:id/stop` | `202`. Run becomes `stopping`, then `stopped` |
| POST | `/api/runs/:id/resume` | `202`. Only for `stopped`/`interrupted`; `409` otherwise or if another run is active |
| DELETE | `/api/runs/:id` | Only when not active |
| GET | `/api/runs/:id/events` | SSE (§4) |
| GET | `/api/runs/:id/export?format=csv\|json&...` | File download. Filters as in 10 §2 |
| GET | `/api/runs/:id/log?level=&approach=&source=&after=` | Log events |
| GET | `/api/runs/:id/log.jsonl`, `/summary.json`, `/summary.md` | Log and summary files |
| GET | `/api/days/:day/:state/:county/export?format=` | Day + county export |

Reading records, files, days and matches goes through the Data API (10). The v0.1 endpoints `/api/runs/:id/records` and `/api/runs/:id/documents/:docId` are removed.

## 4. Progress events (SSE + CLI)

```ts
type RunEvent =
  | { type: 'run:status'; runId; status; at }
  | { type: 'discovery:step'; runId; step: 'D1'|'D2'|'D3'|'D4'|'D5'|'D6'; status; found?: number }
  | { type: 'discovery:source'; runId; source: DiscoveredSourceSummary }
  | { type: 'approach:budget'; runId; approach; used: Budget; share: Budget; slots: number; status }
  | { type: 'collector:status'; runId; approach; collectorId; sourceId; status; reasonCode?; reasonDetail?; manualUrl? }
  | { type: 'collector:progress'; runId; approach; collectorId; sourceId; phase?; done; total: number | null; counters }
  | { type: 'workitem:added'; runId; approach; collectorId; key; handedOffBy?: string }
  | { type: 'log'; runId; approach?; sourceId?; level; msg; at }
  | { type: 'run:finished'; runId; status; durationMs; summaryUrl };
```
Progress events are throttled to ≤ 2 per second per collector, and budget events to ≤ 1 per second per approach.

## 5. CLI (`wellcrawl`)

| Command | Purpose |
|---|---|
| `wellcrawl states`, `wellcrawl counties <state>` | Reference lists |
| `wellcrawl collectors` | Collectors by approach |
| `wellcrawl crawl --state NC --county Mecklenburg [--approaches api,browser,download] [--seed URL]... [--seeds-file f] [--types wells,water_levels] [--max-minutes 90] [--max-records N] [--max-downloads N] [--no-documents] [--json]` | Start with live progress. Ctrl+C stops the run so it can be resumed |
| `wellcrawl runs [--day 2026-12-04] [--from --to] [--state] [--county] [--status]` | History, grouped by day |
| `wellcrawl runs show <runId>` | Run detail with approach and collector tables |
| `wellcrawl runs stop <runId>` / `runs resume <runId>` | Stop and resume |
| `wellcrawl runs log <runId> [--follow] [--level] [--approach]` | Log |
| `wellcrawl runs delete <runId>` | Delete |
| `wellcrawl days [--state --county]` | Collection days with counts |
| `wellcrawl export (--run <id> \| --day <d> --state --county \| --from --to --state --county) --format csv\|json [--approach] [--source] [--types] [--out dir] [--with-documents]` | Export with Data API filters |
| `wellcrawl serve [--port 3000]` | Web UI and Data API |

Exit codes:

| Code | Meaning |
|---|---|
| `0` | completed |
| `2` | completed_with_errors |
| `3` | failed |
| `4` | stopped |
| `64` | usage error |
| `75` | another run is active |

## 6. UI acceptance criteria

1. Starting a crawl shows the discovery steps within 1 s. Discovered sources and approach rows appear live without a reload.
2. The three approach panels each show their budget bars. A test run with a small budget shows an approach reach `waiting_budget` and continue when another approach finishes.
3. **Stop** during collection gives `stopped` within the in-flight timeout. **Resume** continues the same run, and no URL appears twice in `page_visits`.
4. History groups runs by day, with runs inside each day under their county. The day view combines the runs of that county and day.
5. The explorer filters by every parameter in 10 §2, pages correctly (`total`, `next_offset`), opens PDFs and images inline, and shows the matching API URL.
6. Every record shown in the explorer displays its source, URL, retrieval date, acquisition method, county assignment method, and the original field for each mapped field.
7. Keyboard accessible, status never shown by color alone, and the layout works at 1280 px and 768 px.
