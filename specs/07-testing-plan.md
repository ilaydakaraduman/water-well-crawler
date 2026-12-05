# 07 — Testing Plan

Tools: `node:test` and `node:assert` (as in v0.1), a local HTTP fixture server for HTTP and browser tests, Playwright for browser collectors and UI end-to-end tests.

Rule: **the default test suite never touches the real network.** Live tests are opt-in.

Fixtures are **generic and synthetic**:
- Hosts like `county.example.gov` and `gis.example.gov`, served by the local fixture server through a host-mapping table.
- No real county data or real agency hosts appear in fixtures, so the tests can't hide place-specific code.

## 1. Unit tests (core)

| Area | Cases |
|---|---|
| **Host check (required)** | `test/no-hardcoded-hosts.test.ts`: (1) scans every file under `src/` (`.ts`, `.js`, `.html`, `.css`, `.json`) for URLs and bare domain names; (2) fails if any host isn't in the nationwide allow-list in 02 §6 rule 1, or `127.0.0.1`/`localhost`; (3) fails if `raw.githubusercontent.com` is used outside `/cisagov/dotgov-data/`. Domain *patterns* (`.gov`, `.us`) are allowed. Hostnames are not |
| **No place-specific data** | The same test fails on (1) five-digit GEOID string literals outside `src/geo/`, and (2) string literals ending in ` County` or ` Parish` outside `src/geo/`. `src/geo/counties.json` must contain only the state/county FIPS list fields |
| URL normalization, visited set | As in v0.1, plus: the visited set is restored from `page_visits` after resume; a URL fetched over HTTP is refused as a browser `goto` (`cached`) |
| robots.txt | As in v0.1, plus `Crawl-delay`, `Sitemap:` lines, and the real Wikidata and USGS rules as regression fixtures |
| Host gate | Nationwide host allowed; discovered host allowed only after acceptance; subdomain of an accepted domain allowed; redirect to an unaccepted host refused |
| Terms gate | `.gov`/`.us` patterns; ArcGIS org government checks (host, website, name); `linked_from_gov` only for detected platform types; prohibition phrase detection with near-miss negatives; seed bypasses the government rule but not robots |
| Budget manager | Equal shares for 3, 2 and 1 approaches; waiting at the share; leftover split when an approach finishes; never less than the equal share; deadline stops all |
| Fair queue | Two approaches on one host alternate; slots are re-split when an approach finishes |
| County assignment | Each method in 02 §3; point-in-polygon with multipolygons and holes; county field matching by name, FIPS and GEOID; out-of-area dropped and counted |
| Field vocabulary | Classification of sample layer schemas as wells, levels, quality or not relevant; mapping fills `field_sources`; unit suffixes `_m`/`_ft` |
| Personal data | Removal by field name and by value pattern; counts; registry contact email never stored |
| Day grouping | `collection_day` from local time, including runs started just before midnight; a resume on the next day keeps the day |
| Matching | Exact ID, same SHA-256, distance thresholds, low-accuracy cap, run and day scopes, across approaches |
| Exporters | CSV layout `<method>/<source>/…`, provenance columns, personal fields excluded, documents excluded by default |

## 2. Collector tests (fixtures)

Each collector runs against the fixture server and is checked for:
- record counts per kind
- `acquisition_method`, county assignment and `field_sources` on every record
- checkpoint and resume mid-item (stop after page 2 → resume → same total, no duplicates)
- empty results
- a 500 followed by success
- one malformed row (rejected, the rest continue)

| Collector | Fixture |
|---|---|
| `arcgis.layers` | A synthetic MapServer with a wells layer (county field), a wells layer without one (spatial filter), a quality table, and a non-relevant layer. Paging over 3 pages |
| `arcgis.files` | CSV, XLSX, GeoJSON and zipped CSV items; a shapefile stored only |
| `web.files` | CSV and PDF from a sitemap; files handed off by the browser; a file over the size cap |
| `web.browser` | A small static site with a JS-rendered table, a JSON XHR, file links, an ArcGIS service link, a terms page, a single-field search form, and a login page that must stop the site |
| `web.archive` | A static mock of a Laserfiche-WebLink-style archive (markers, folders, search, metadata, a download button serving a PDF). Not a copy of the product's code |
| `discovery.*` | Fixture catalog search results, a registry CSV with County and State rows (including contact emails that must not be stored), sitemaps with an index, robots.txt files |
| National (`us.*`) | Recorded responses, trimmed and reviewed so they don't name a county beyond what the URL already contains |

## 3. Integration tests

- **Full offline run:** discovery → plan → three approaches → matching → summary against the fixture server. Checks:
  - every approach produced records
  - the budget event sequence
  - no URL appears twice in `page_visits`
  - day folder layout
  - `summary.json` fields from 06 §3
- **Stop and resume:**
  1. stop during each approach
  2. kill the process (gives `interrupted`)
  3. resume
  
  Totals match an uninterrupted run.
- **Budget fairness:** with a tiny record budget and one approach that has lots of data, the other approaches still reach their share.
- **Secret leak test:** as in v0.1, over logs, DB, summaries, exports and Data API output.
- **Lock test:** a second run while one is active → exit code 75 or `409`.

## 4. Collector conformance suite

Runs over every registered collector:
1. Unique, dotted, lowercase IDs, and a valid `approach`.
2. Every record emitted in fixtures carries the provenance, county and `field_sources` columns.
3. No requests to hosts outside the host gate.
4. Stop is honoured within 5 s, with a cursor saved.
5. Static check: no `fetch`, `fs`, `process.env` or `playwright` imports under `src/collectors/**`.

## 5. Web UI and Data API tests

- **Data API:**
  - every filter in 10 §2, alone and combined
  - unknown params give `400`
  - paging: `total`, and `next_offset` is null on the last page
  - JSON and CSV give the same rows
  - `405` on POST
  - `421` on a foreign `Host`
  - file paths resolved only from the database (path traversal attempts fail)
  - `403 PERSONAL_DATA` on protected raw files
- **SSE:** order of discovery, budget and collector events, and replay.
- **End-to-end (Playwright, against fixture collectors):**
  - new crawl with seeds
  - live discovery panel
  - three approach panels with budget bars
  - Stop, then Resume
  - history grouped by day, and the day view
  - explorer filters, a PDF opening inline, the API URL box
  - accessibility check

## 6. Live smoke tests (opt-in)

- **Command:** `LIVE=1 npm run test:live`, run by hand only.
- **Counties:** Mecklenburg (37119) and Wake (37183), NC; Franklin (39049), OH. The county list lives in the test file, not in `src/`.
- **Loose checks:**
  - discovery accepts at least one ArcGIS service and one agency site for 37119
  - every approach ends with records or a logged reason
  - no `UNEXPECTED` errors
- **Expected findings:** the Mecklenburg findings listed in 08 §3 are compared and reported as found or missing. This is a **report**, not a pass/fail gate, because the catalog changes over time.

## 7. CI

Typecheck (`tsc --noEmit`) plus all default tests on Node 24, Windows and Ubuntu. The host check runs in the default suite.
