# Water Well Crawler

A polite research crawler that collects public groundwater data — wells, water levels, water quality, driller reports and related documents — for **any US county**, then serves it locally through a web interface and a read-only Data API.

You pick a state and a county. The crawler finds that county's data sources at run time (nothing about any county or agency is hard-coded) and collects them with three approaches that run side by side with equal budgets:

| Approach | `acquisition_method` | What it does |
|---|---|---|
| API | `api` | USGS WaterServices, USGS OGC API, NGWMN, and any ArcGIS map/feature service discovered for the county |
| Browser | `browser` | Headless Chromium (Playwright) walks county and state agency websites and Laserfiche WebLink document archives |
| Download | `download` | Water Quality Portal files and data files (CSV, XLSX, GeoJSON, zip, PDF) found on agency sites and ArcGIS |

Every record carries its provenance: the approach and collector, source URL, raw file, retrieval time, and **how it was assigned to the county** (county filter, county field, point-in-polygon, ...). Records found by more than one approach are all kept and flagged as duplicates. Data is grouped by collection day: `data/runs/YYYY-MM-DD/<run>`.

## Crawl rules

- robots.txt, site terms and per-host rate limits are respected; the User-Agent is honest and never disguised.
- No CAPTCHA solving and no logins. Pages behind either are skipped and logged.
- Personal data (e.g. private-well owner names and street addresses) is kept out of exports unless `EXPORT_PERSONAL_INFO=true`.
- Credentials, if any, come only from a local `.env` and are never logged.

## Install

Requires **Node.js 24** or newer (native TypeScript and `node:sqlite`).

```sh
git clone https://github.com/ilaydakaraduman/water-well-crawler.git
cd water-well-crawler
npm install
npx playwright install chromium-headless-shell   # about 150 MB, for the browser approach
cp .env.example .env                              # optional; see the comments in the file
```

Settings in `.env` (all optional): `CRAWLER_CONTACT_EMAIL` (added to the User-Agent), `DATA_DIR` (default `./data`), `PORT` (default `3000`), `EXPORT_PERSONAL_INFO` (default `false`), `LOG_LEVEL`.

## Web interface

```sh
npm run serve                 # or: npm run serve -- --port 3100
```

Open <http://127.0.0.1:3000/>. The server listens on localhost only.

- `/`: start a crawl (state, county, approaches, budgets)
- `/runs/:id`: live progress per approach, with discovery results and budgets
- `/history`: all runs, grouped by day
- `/days/:day/:state/:county`: one county's records for one day, by approach and kind
- `/explore`: search and filter records, open provenance and stored documents
- `/api`: Data API reference

## CLI

```sh
npm run cli -- states
npm run cli -- counties NC
npm run cli -- crawl --state NC --county Wake --max-minutes 45
npm run cli -- crawl --state NC --county Mecklenburg --approaches api,download --max-records 100000
npm run cli -- runs                         # runs grouped by day
npm run cli -- runs show <runId>
npm run cli -- runs log <runId> --level warn
npm run cli -- stop <runId>                 # or Ctrl+C during a crawl
npm run cli -- resume <runId>
npm run cli -- days --state NC --county Wake
npm run cli -- export --day 2026-12-05 --state NC --county Wake --format csv
npm run cli -- export --run <runId> --format json --out ./exports
```

Exit codes: `0` completed, `2` completed with errors, `3` failed, `4` stopped, `64` usage error, `75` another crawl is running.

## Data API

Read-only JSON (or CSV) at `http://127.0.0.1:3000/api/data/v1`. It accepts only GET and HEAD, and returns 400 for an unknown or malformed filter.

```sh
curl "http://127.0.0.1:3000/api/data/v1/meta"
curl "http://127.0.0.1:3000/api/data/v1/days"
curl "http://127.0.0.1:3000/api/data/v1/days/2026-12-05"
curl "http://127.0.0.1:3000/api/data/v1/days/2026-12-05/records?state=NC&county=Wake&kind=wells&acquisition_method=api&limit=50"
curl "http://127.0.0.1:3000/api/data/v1/records?from=2026-12-01&to=2026-12-31&state=NC&county=Mecklenburg&kind=water_quality&format=csv" -o quality.csv
curl "http://127.0.0.1:3000/api/data/v1/runs?day=2026-12-05"
curl "http://127.0.0.1:3000/api/data/v1/matches?run=<runId>"
curl "http://127.0.0.1:3000/api/data/v1/files?day=2026-12-05&doc_kind=driller_report"
```

Common filters: `day` or `from`/`to` (YYYY-MM-DD), `state`, `county` (needs `state` unless it is a 5-digit GEOID), `kind` (`wells`, `water_levels`, `water_quality`, `driller_reports`, `documents`), `acquisition_method`, `source`, `run`, `q`, `limit`, `offset`, `sort`, `order`, `format=csv`. JSON responses use a paging envelope (`items`, `total`, `next_offset`); CSV responses carry `X-Total-Count`. Full reference: [specs/10-data-api.md](specs/10-data-api.md).

## Development

```sh
npm test            # node:test suite, including a check that no county or agency host is hard-coded
npm run typecheck
```

## Specifications

The design is in [`specs/`](specs/). Start with [specs/README.md](specs/README.md) (decisions and phases) and [specs/09-how-it-works.md](specs/09-how-it-works.md) (a run step by step, plus the Mecklenburg and Wake validation results).

| Spec | Topic |
|---|---|
| [00](specs/00-requirements.md) | Requirements |
| [01](specs/01-architecture.md) | Architecture and dependencies |
| [02](specs/02-approaches-and-collectors.md) | The three approaches and the collectors |
| [03](specs/03-data-model.md) | Data model and provenance |
| [04](specs/04-web-interface.md) | Web interface, run-control API, CLI |
| [05](specs/05-crawl-rules.md) | Crawl rules: robots, terms, rate limits, browser |
| [06](specs/06-logging.md) | Logging |
| [07](specs/07-testing-plan.md) | Testing plan |
| [08](specs/08-source-catalog.md) | Source catalog |
| [09](specs/09-how-it-works.md) | How it works, with validation runs |
| [10](specs/10-data-api.md) | Data API |
