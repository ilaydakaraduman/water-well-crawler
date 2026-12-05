# 10 — Data API (read-only)

A read-only HTTP API over the stored data, served by the same Express server on `127.0.0.1`. The web interface's history, day view and data explorer use it, and other local tools can too.

## 1. Rules

- **Base path:** `/api/data/v1`.
- **Read-only:** only `GET` and `HEAD`. Every other method gets `405`. No endpoint starts, stops or changes anything; run control stays under `/api/runs` (04 §3).
- **Localhost only:**
  - the server binds to `127.0.0.1`
  - requests whose `Host` header isn't `127.0.0.1:<port>` or `localhost:<port>` get `421`, which protects against DNS rebinding
  - no CORS headers are sent
- **Formats:** JSON by default. CSV with `format=csv` or `Accept: text/csv`.
- **Errors:** `{ "error": { "code": "BAD_FILTER", "message": "...", "param": "from" } }` with status `400`, `404`, `405` or `421`.
- **Personal data:** record outputs never include fields removed under 03 §4, in either format.

## 2. Common filters

Every listing endpoint accepts these, and the export endpoints accept the same ones.

| Param | Example | Meaning |
|---|---|---|
| `day` | `2026-12-04` | One collection day |
| `from`, `to` | `2026-12-01`, `2026-12-04` | Inclusive range of collection days. Can't be used with `day` |
| `state` | `NC` | State code or FIPS |
| `county` | `Mecklenburg`, `119`, `37119` | Resolved like the CLI. Requires `state` unless a GEOID is given |
| `source` | `us.wqp`, `arcgis:*` | `source_id`. Comma list; a trailing `*` matches a prefix |
| `acquisition_method` | `api,download` | Comma list of `api`, `browser`, `download` |
| `kind` | `wells` | `wells`, `water_levels`, `water_quality`, `driller_reports`, `documents` |
| `run` | `20261204143005-1a2b3c4d` | Limit to one run (comma list allowed) |
| `county_assignment` | `point_in_polygon` | Comma list of assignment methods |
| `confidence` | `high,medium` | County confidence |
| `q` | `nitrate`, `"Q 66C1"` | Free text over `search_text`. Words are ANDed, and quotes keep a phrase together |
| `sort`, `order` | `retrieved_at`, `desc` | Sortable columns are listed per kind in `GET /meta` |
| `limit` | `100` | Default 100. Maximum 1,000 for JSON and 50,000 for CSV |
| `offset` | `200` | Default 0 |

Validation:
- Unknown params get `400 BAD_FILTER`, so a typo doesn't silently return everything.
- Dates must be `YYYY-MM-DD`.

## 3. Paging envelope

```json
{
  "items": [ ... ],
  "total": 12485,
  "limit": 100,
  "offset": 200,
  "next_offset": 300,
  "filters": { "day": "2026-12-04", "state": "NC", "county_geoid": "37119", "kind": "wells" },
  "links": { "self": "/api/data/v1/records?...&offset=200", "next": "/api/data/v1/records?...&offset=300", "csv": "/api/data/v1/records?...&format=csv" }
}
```

- `next_offset` is `null` on the last page.
- `total` is the exact count for the filters.
- CSV responses carry the same paging information in the `X-Total-Count` and `X-Next-Offset` headers and a `Link: <...>; rel="next"` header. The body is the rows only.

## 4. Endpoints

| Path | Returns |
|---|---|
| `GET /meta` | Kinds, columns and sortable columns per kind, enum values (approaches, assignment methods, statuses), limits, app version |
| `GET /days` | Collection days, newest first, each with the state/county groups, run count, record counts per kind and per approach, and the document count. Accepts `from`, `to`, `state`, `county` |
| `GET /days/:day` | One day: its state/county groups, each with runs (id, status, start, duration, counts) and totals |
| `GET /days/:day/records` | Records collected that day. Same as `/records?day=:day` |
| `GET /records` | Records across days. **With `kind`:** full rows of that kind. **Without `kind`:** a slim summary across kinds (`kind`, `id`, `day`, `run_id`, `source_id`, `acquisition_method`, `title`, `retrieved_at`), used for search across everything |
| `GET /records/:kind/:id` | One record, with all columns (§5), its raw file reference (`raw_url`), linked documents, its well's levels and quality counts, and its duplicate flags (`well_matches`, both scopes) |
| `GET /runs` | Runs, filterable by day, range, state, county and status |
| `GET /runs/:runId` | One run: options, sessions (stops and resumes), budget use per approach, collectors and sources with status and counts, discovered sources with terms decisions |
| `GET /runs/:runId/records` | Records of one run. Same as `/records?run=:runId` |
| `GET /runs/:runId/discovered` | Discovered sources for the run, including rejected ones and why |
| `GET /files` | Stored files: documents and data files, filterable by the common filters plus `content_type` and `doc_kind`. With `include_raw=true`, raw responses too (metadata only) |
| `GET /files/:fileId` | File metadata and the records that cite it |
| `GET /files/:fileId/content` | The file itself. PDF and images are sent with `Content-Disposition: inline` so the browser displays them; other types download. The path is looked up in the database and checked to be inside `DATA_DIR`, never taken from the request |
| `GET /matches` | Duplicate flags, filterable by day, county, run, scope and confidence |

**Raw files and personal data:** `GET /files/:fileId/content` for a raw response (`include_raw`) is refused with `403 PERSONAL_DATA` when the response came from a source that had personal fields removed, unless `EXPORT_PERSONAL_INFO=true`. Documents flagged `may_contain_personal_info` are served for local viewing with an `X-May-Contain-Personal-Info: true` header. The explorer shows a notice for them.

## 5. Record shape (JSON)

```json
{
  "kind": "wells",
  "id": 84213,
  "collection_day": "2026-12-04",
  "run_id": "20261204143005-1a2b3c4d",
  "state_code": "NC",
  "county_geoid": "37119",
  "source": { "id": "arcgis:services.example.gov/Wells/MapServer/0", "name": "Private Wells", "publisher": "..." },
  "acquisition_method": "api",
  "collector_id": "arcgis.layers",
  "source_url": "https://.../query?...",
  "retrieved_at": "2026-12-04T19:31:07Z",
  "raw": { "ref": "raw/api/.../ab12....json", "locator": "feature:203", "url": "/api/data/v1/files/raw-5521/content" },
  "county_assignment": { "method": "point_in_polygon", "detail": "point in Census polygon 37119", "confidence": "high" },
  "field_sources": { "well_depth_ft": "Total_Depth", "latitude": "geometry.y", "longitude": "geometry.x" },
  "data": { "source_record_id": "...", "well_depth_ft": 245, "...": "..." },
  "extra": { "...": "..." },
  "matches": [ { "scope": "day", "confidence": "likely", "other": "/api/data/v1/records/wells/80117" } ]
}
```

CSV has one column per field, with the nested objects flattened as `source_id`, `county_assignment_method`, and so on. `field_sources` and `extra` are JSON strings.

## 6. Examples

```
GET /api/data/v1/days?state=NC&county=Mecklenburg
GET /api/data/v1/days/2026-12-04/records?state=NC&county=37119&kind=wells&acquisition_method=browser
GET /api/data/v1/records?from=2026-12-01&to=2026-12-04&county=37119&kind=water_quality&q=nitrate&format=csv&limit=50000
GET /api/data/v1/runs/20261204143005-1a2b3c4d/records?kind=documents&source=archive:*
GET /api/data/v1/records/wells/84213
GET /api/data/v1/files?day=2026-12-04&county=37119&doc_kind=driller_report
GET /api/data/v1/files/912/content
```

## 7. In the web interface

- The data explorer (04 §2.6) is built only on these endpoints.
- It shows the API URL for the current filters, with **Copy** and **Open JSON / CSV** buttons.
- The `/api` page (04 §2.7) lists the endpoints and filters from `GET /meta`, with example links built from the most recent day in the database.
