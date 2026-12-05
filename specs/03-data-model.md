# 03 — Data Model

v0.2 changes: day grouping, `acquisition_method`, county assignment, field provenance, discovered sources, work items for budgets and resume, and day-level duplicate flags. The v0.1 database is not migrated: v0.2 starts with an empty `data/` folder, and the v0.1 folder is kept as `data-v1/` (README §Code changes).

## 1. Principles

- **Keep everything, flag duplicates.** Every record row belongs to one `(run_id, source_id, acquisition_method)`. Duplicates across approaches, sources and runs are kept and flagged in `well_matches`. There is no merged "golden" well. Cleaning comes later.
- **Provenance on every row.** Every record row has:

  | Column | Meaning |
  |---|---|
  | `source_id`, `source_name`, `publisher` | Where the record came from |
  | `source_url` | The normalized request URL, with credentials removed |
  | `retrieved_at` | When it was fetched (ISO-8601 UTC) |
  | `raw_ref`, `raw_locator` | The raw file it came from, and where in that file |
  | `acquisition_method`, `collector_id` | Which approach and collector collected it |
  | `discovered_source_id` | The discovered source behind it, if any |
  | `county_assignment_method`, `county_assignment_detail`, `county_confidence` | How it was assigned to the county |
  | `field_sources_json` | Which original field filled each common field |

- **Normalized + original.** Canonical fields hold converted values. `orig_value` and `orig_unit` keep the publisher's value. Unmapped publisher fields go into `extra_json`.
- **Day grouping.** `collection_day` (`YYYY-MM-DD`) is the local calendar day the run *started*, in the machine's time zone. A resumed run keeps it. It is copied onto every record row so day queries need no join.
- **Nullable by default.** Only identity, provenance and county-assignment columns are `NOT NULL`.

## 2. Storage layout

```
data/
  wellcrawl.db                                 # one database for all days and runs
  cache/geo/<geoid>.geojson                    # county boundary from TIGERweb (re-fetched if older than 30 days)
  logs/app-YYYY-MM-DD.jsonl                    # process log (06)
  runs/
    <YYYY-MM-DD>/                              # collection_day
      <runId>/                                 # e.g. 20261204143005-1a2b3c4d (local start time + random suffix)
        raw/<approach>/<sourceKey>/<sha256>.<ext>          # every response, rendered page and captured JSON
        documents/<approach>/<sourceKey>/<sha256>.<ext>    # original downloaded files (PDF, TIFF, images, data files)
        log.jsonl
        summary.json
        summary.md
        exports/                               # CLI exports only
```

`<sourceKey>` is the `source_id` made filesystem-safe: characters other than `[A-Za-z0-9._-]` are replaced by `_` and the result is cut to 80 characters plus an 8-character hash. Paths in the database are relative to the run folder.

## 3. Entities

### Run
`id`, `collection_day`, `timezone`, `state_code`, `state_fips`, `county_fips`, `county_geoid`, `county_name`, `options_json` (selected approaches, seed URLs, data kinds, budgets), `status` (`queued|running|stopping|stopped|completed|completed_with_errors|failed|interrupted`), `started_at`, `finished_at`, `duration_ms` (active time only, excluding stopped periods), `resume_count`, `budget_json` (the shares and use per approach), `app_version`, `summary_json`.

`stopped` and `interrupted` runs can be resumed (09 §7).

### RunSession
One row per start or resume: `run_id`, `seq`, `started_at`, `ended_at`, `end_reason` (`finished|stopped|crashed|deadline`). Durations and the stop and resume history come from here.

### DiscoveredSource
`run_id`, `id`, `kind`, `url`, `host`, `title`, `publisher`, `discovered_by`, `evidence_json`, `approach`, `terms_decision`, `terms_evidence`, `robots_status`, `score`, `created_at`. See 02 §3 for the enums. Rejected candidates are stored as well, with `terms_decision = skipped:<reason>`, so the log shows what was found and why it wasn't used.

### WorkItem
`id`, `run_id`, `approach`, `collector_id`, `key` (UNIQUE per run), `payload_json`, `discovered_source_id`, `handed_off_by` (work item id), `status`, `cursor_json`, `attempts`, `reason_code`, `reason_detail`, `started_at`, `finished_at`, counters (`requests`, `bytes`, `records`, `downloads`).

### RunCollector (replaces RunSource)
One row per `(run_id, approach, collector_id, source_id)` with status, reason, manual URL, timings and counters per entity: `requests`, `pages_visited`, `cache_hits`, `bytes`, `downloads`, `wells`, `water_levels`, `water_quality`, `driller_reports`, `documents`, `records_rejected`, `out_of_area`, `personal_fields_removed`, `notes_json`. The UI and summary aggregate these by approach, collector and source.

`reason_code` enum: `TERMS_PROHIBITED`, `NOT_GOVERNMENT`, `ROBOTS_DISALLOWED`, `CAPTCHA`, `LOGIN_REQUIRED`, `BLOCKED_BY_SITE`, `NOT_RELEVANT`, `NO_PUBLIC_ACCESS`, `HTTP_ERROR`, `CIRCUIT_OPEN`, `PARSE_ERROR`, `LIMIT_REACHED`, `STOPPED`, `UNEXPECTED`.

### Columns shared by every record table
`id INTEGER PK`, `run_id`, `collection_day`, `state_code`, `county_geoid`, `source_id`, `source_name`, `publisher`, `collector_id`, `acquisition_method` (`api|browser|download`), `discovered_source_id`, `source_url`, `retrieved_at`, `raw_ref`, `raw_locator`, `county_assignment_method`, `county_assignment_detail` (for example `field COUNTY = 'X'` or `point in Census polygon 37xxx`), `county_confidence` (`high|medium|low`), `field_sources_json`, `extra_json`, `search_text`.

`county_confidence` follows from the method:

| Method | Confidence |
|---|---|
| `api_county_filter`, `record_county_field`, `point_in_polygon` | high |
| `publisher_jurisdiction`, `archive_metadata` | medium |
| `search_context`, `seed_assumed` | low |

`field_sources_json` maps each filled canonical field to the original field path, for example `{"well_depth_ft": "Total_Depth", "latitude": "geometry.y", "construction_date": "DATE_DRILLED"}`. Converted values also name the conversion: `{"well_depth_ft": "WELL_DEPTH_M (m→ft)"}`.

`search_text` is a lower-cased concatenation of IDs, names, characteristic, title and source name. Free-text search (10 §3) uses it.

### Well (inventory + construction)
| Field | Type | Notes |
|---|---|---|
| `source_record_id` | text, req | Publisher ID, or `<layer>:<objectid>` when there is no better one |
| `alt_ids_json` | json | Other IDs the publisher cites |
| `name` | text | |
| `latitude`, `longitude` | real | WGS84 |
| `horizontal_datum_orig` | text | |
| `location_accuracy` | text enum | `surveyed`, `gps`, `map`, `address_geocode`, `parcel_centroid`, `unknown`, plus `location_accuracy_note` |
| `land_surface_elev_ft`, `elev_datum` | real, text | |
| `well_depth_ft`, `hole_depth_ft` | real | |
| `casing_json`, `screens_json` | json | `[{top_ft, bottom_ft, diameter_in, material}]` |
| `aquifer_name`, `aquifer_code` | text | |
| `well_use`, `well_use_orig` | text | `domestic`, `public_supply`, `irrigation`, `monitoring`, `industrial`, `observation`, `other`, `unknown` |
| `well_status` | text | |
| `construction_date` | text | ISO date; partial dates allowed. USGS `YYYYMMDD` is converted (fixes the v0.1 known issue) |
| `driller_name`, `driller_license` | text | Business information, not personal |
| `site_type_orig` | text | |

### WaterLevel
`well_source_record_id`, `measured_at`, `measured_at_utc`, `depth_to_water_ft`, `water_level_elev_ft`, `elev_datum`, `parameter_code`, `method`, `qualifiers`, `approval`, `orig_value`, `orig_unit`.

### WaterQualityResult
`well_source_record_id`, `activity_id`, `sampled_at`, `characteristic`, `characteristic_code`, `fraction`, `value`, `value_text`, `unit`, `detection_condition`, `detection_limit`, `detection_limit_unit`, `method`, `lab`, `qualifiers`.

### DrillerReport
`well_source_record_id` (nullable), `report_id`, `report_type` (`GW-1`, `well_completion`, `well_log`, `permit`, `unknown`), `completed_on`, `driller_name`, `driller_license`, `total_depth_ft`, `yield_gpm`, `static_level_ft`, `document_ids_json`. There's no OCR, so fields come only from structured data, archive metadata and link context, and `field_sources_json` says which.

### Document (stored file)
`id`, plus the shared columns, plus:
- **File:** `url`, `original_filename`, `content_type`, `bytes`, `sha256`, `path` (relative to the run folder)
- **Classification:** `kind` (`driller_report|well_log|geophysical_log|map|data_file|other`) and `title`
- **Link context:** `link_text`, `found_on_url`
- **Archive:** `archive_path` and `archive_metadata_json` (template fields)
- **Links:** `well_source_record_id`
- **Privacy:** `may_contain_personal_info`, set for driller reports and permits, and for any scan or PDF from an archive

Data files that a collector parses into records (CSV, Excel, zip) are documents of kind `data_file`, and the records cite them through `raw_ref`.

### PageVisit
`run_id`, `approach`, `collector_id`, `source_id`, `url_normalized`, `method`, `body_hash`, `via` (`http|browser|browser_download`), `status`, `bytes`, `started_at`, `duration_ms`, `attempts`, `outcome` (`ok|cached|robots_blocked|host_refused|error|captcha|budget_refused`), `raw_ref`. A unique index on `(run_id, method, url_normalized, body_hash)` enforces one request per URL per run. The channel isn't part of the key, so a URL is requested once whatever the channel.

### WellMatch
`scope` (`run|day`), `run_id` (scope `run`) or `collection_day` + `county_geoid` (scope `day`), `a_record_id`, `b_record_id`, `a_source_id`, `b_source_id`, `a_method`, `b_method`, `confidence` (`exact_id|likely|possible`), `rule`, `distance_m`, `depth_diff_pct`.

## 4. Personal information (NFR-9)

- **Detection:** personal fields are detected generically. Field names come from the vocabulary in 02 §5, and value patterns catch email addresses and phone numbers.
- **Removal:** the sink removes them from `extra_json` before insert unless `EXPORT_PERSONAL_INFO=true`, and counts the removals.
- **Raw files:** they keep the original content and stay on the local disk.
- **Exports and Data API record outputs** never contain removed fields (10 §5).
- **Documents** with `may_contain_personal_info` are viewable on localhost (10 §4). They are left out of exports unless `--with-documents` is given *and* `EXPORT_PERSONAL_INFO=true`.

## 5. SQLite schema notes

- `node:sqlite`, WAL mode, `foreign_keys=ON`. A fresh schema has version 2, and migrations are numbered SQL files.
- **Indexes on every record table:**
  - `(collection_day, county_geoid)`
  - `(run_id, source_id)`
  - `(acquisition_method)`
  - `(county_geoid, collection_day, source_id)`
- **Unique indexes, which make resume idempotent:**
  - `wells (run_id, source_id, acquisition_method, source_record_id)`
  - levels and quality on the same columns plus their measurement key (`measured_at` + `parameter_code`; `activity_id` or `sampled_at` + `characteristic` + `fraction` + `value_text`)
  - `documents (run_id, sha256, source_id)`
- `search_text` is indexed for `LIKE` prefix use. FTS5 is used when the Node SQLite build includes it, checked at startup.
- Deleting a run removes its rows and its folder, and the day folder too when it becomes empty.

## 6. Duplicate flags

The matcher compares wells from **different sources or different approaches**:
- **When:** at run end (scope `run`), then again across all runs with the same `collection_day` and `county_geoid` (scope `day`, recomputed after each run).
- **Rules:**
  1. `exact_id`: a shared identifier after normalization, or the same `sha256` of the source file.
  2. `likely`: ≤ 30 m apart, and depths both null or within 10 %.
  3. `possible`: ≤ 100 m apart, unless either location is `address_geocode` or `parcel_centroid`. For those the limit is 30 m and the maximum confidence is `possible`.
- **Lookup:** a grid index with cells of about 0.001°.
- **Advisory only:** matches never change records.

## 7. Export formats

Exports use the same filters as the Data API (10 §2). They work for a run, a day + county, or a date range.

### CSV (zip)
```
<county>-<state>-<day or range>.zip
  manifest.json                                  # filters, runs included, counts per approach/source/kind, app version
  <acquisition_method>/<sourceKey>/wells.csv
  <acquisition_method>/<sourceKey>/water_levels.csv
  <acquisition_method>/<sourceKey>/water_quality.csv
  <acquisition_method>/<sourceKey>/driller_reports.csv
  <acquisition_method>/<sourceKey>/documents.csv  # metadata and relative path; files only with --with-documents (§4)
  _cross_source/well_matches.csv
```
- UTF-8 with BOM, RFC 4180, one header row. JSON columns are serialized as JSON strings.
- Every row includes the provenance and county-assignment columns from §3, plus `field_sources_json`.

### JSON
Same structure as v0.1, with an extra grouping level: `{ filters, runs: [...], approaches: [{ method, sources: [{ sourceId, ..., wells: [...], ... }] }], wellMatches: [...] }`. Keys are camelCase in JSON and snake_case in CSV and the database. Large exports are streamed.
