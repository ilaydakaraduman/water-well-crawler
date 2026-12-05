# 09 — How It Works

Status: **target design v0.2** (2026-12-04). This file describes how the application acquires data after the v0.2 changes: three acquisition approaches, discovery of sources at run time, day grouping, and stop/resume. Each collector section ends with a short **Today** note on what the v0.1 demo does.

Related specs: approaches and collectors in [02](02-approaches-and-collectors.md), data model in [03](03-data-model.md), crawl rules in [05](05-crawl-rules.md), Data API in [10](10-data-api.md).

## 1. The run, step by step

| Step | What happens | Network? | Stored |
|---|---|---|---|
| 1. Create | The user picks a state and county, plus optional seed URLs, approaches and budgets. The county is resolved from the bundled state/county FIPS list, which is the only reference data in the code. | No | `runs` row with `collection_day` (local date), folder `data/runs/<YYYY-MM-DD>/<runId>/` |
| 2. Discover | The discovery stage (§2) finds sources for this county: the county boundary, ArcGIS catalog items, official .gov websites, sitemaps and seed URLs. Each candidate passes the robots.txt and terms gates (05 §2–3). | Yes, within the discovery cap | `discovered_sources` rows, raw responses |
| 3. Plan | The planner turns the national services and each accepted discovered source into **work items** and assigns each one to an approach: API, browser or download. | No | `work_items` rows (`pending`) |
| 4. Collect | The three approaches run at the same time, each with an equal share of request slots, records and downloads (§6). Each approach's collectors take work items from its own queue. | Yes | Records, documents, raw files, `page_visits`, work-item cursors |
| 5. Hand-offs | Collectors add new work items to other approaches' queues. For example, a browser page links a CSV file, which goes to the download queue. These items count against the receiving approach's budget. | No | New `work_items` rows |
| 6. Finish | When every queue is empty or the run budget is used up, approaches stop. The matcher flags likely duplicates in the run, then across all runs of the same day, state and county. | No | `well_matches`, `summary.json`, `summary.md` |
| Stop / resume | **Stop:** workers finish their current request, save cursors, and the run becomes `stopped`. **Resume:** reloads the visited set, the budgets used so far and the pending work items, then continues (§7). | n/a | Same run ID and day folder |

Every request in every step goes through one gate chain (05):
1. URL normalization
2. visited check: a URL is requested at most once per run
3. robots.txt
4. host decision: a nationwide service, or a host accepted by discovery
5. the per-host rate limit with fair queueing across approaches
6. the approach budget
7. fetch with retries
8. raw file saved by SHA-256
9. `page_visits` row

Every record gets these fields:
- **Provenance:** `source_id`, `source_url`, `retrieved_at`, `raw_ref`, and `raw_locator` (row, feature or JSON pointer)
- **How it was collected:** `acquisition_method` and `collector_id`
- **County:** `county_assignment_method` plus a detail
- **Field mapping:** `field_sources_json`, which records which original field filled each common field (03 §3)

## 2. Discovery stage

Discovery runs once per run, before collection. It is capped by `DISCOVERY_MAX_MS` (default 5 min) and `DISCOVERY_MAX_REQUESTS` (default 300), and it doesn't use any approach's budget. Its requests are plain HTTP GETs, done in this order.

### D1. County boundary (Census TIGERweb)
1. **Request:** GET the TIGERweb `State_County` MapServer service info (`?f=json`) and pick the layer named "Counties". The layer number isn't hardcoded.
2. **Request:** GET that layer's `query` with `where=GEOID='<geoid>'`, `outSR=4326`, a generalization offset (about 100 m) and `f=geojson`.
3. **Stored:** the polygon (`data/cache/geo/<geoid>.geojson`, reused across runs) and its bounding box. It's used for spatial queries and point-in-polygon county assignment.
4. **If it fails:** the run continues, and county assignment falls back to county fields and server-side filters. This is logged as a warning.

### D2. ArcGIS catalog search (`www.arcgis.com/sharing/rest/search`)
1. **Request:** GET the search with:
   - `q` = water terms (`well`, `wells`, `groundwater`, `"water level"`, `aquifer`, `borehole`, `"well construction"`) AND (`"<County> County"` OR `"<State name>"`)
   - item types limited to Feature Service, Map Service, Web Map, CSV, Microsoft Excel, GeoJson, Shapefile and File Geodatabase
   - `bbox` set to the county extent
   - pages of `num=100` using `start`, up to 5 pages
2. **Score each item:**
   - keyword hits in title, tags and snippet
   - how much its extent overlaps the county
   - whether the publisher is a government (05 §3.2)
3. **Request, for each Web Map item:** GET `content/items/<id>/data` to read its operational layer URLs. These become map-service candidates.
4. **Request, for each candidate's organization:** GET `portals/<orgId>?f=json` (cached per run) to read the org name for the government check. Search results don't include `orgId`, so it's read from `services*.arcgis.com/<orgId>/…` service URLs. Services on other hosts are checked by host (`.gov`) and by `accessInformation`.
5. **Stored:**
   - map and feature services become `discovered_sources` (kind `arcgis_service`), marked for the API approach
   - file items (CSV, Excel, GeoJSON, Shapefile, FGDB) become kind `arcgis_file`, marked for the download approach
   - each row keeps the search query and score as evidence

### D3. Official websites (.gov registry)
1. **Request:** GET the CISA dotgov registry CSV (`raw.githubusercontent.com/cisagov/dotgov-data/main/current-full.csv`). The file has columns for domain, domain type, organization, suborganization, city, state and security contact email.
2. **Select:**
   - **County sites:** `Domain type = County`, the state matches, and the organization name or domain contains the county name. Election and sheriff-only domains are ranked down.
   - **State sites:** `Domain type = State or territory` and the state matches, ranked by agency keywords (`environment`, `water`, `natural resources`, `geolog`, `deq`, `denr`, `dnr`, `dep` score higher than `health`; Medicaid and cultural rows rank down). The top `DISCOVERY_MAX_STATE_SITES` (default 5) are kept.
   - **State portal:** `<st>.gov`, when the registry lists it, is always added. Agency subdomains such as `deq.<st>.gov` belong to it.
   - **ArcGIS item links:** accepted government ArcGIS items from D2 add the `.gov` hosts linked in their description as `agency_site` candidates (`discoveredBy: arcgis_item_link`).
3. **Stored:** kind `agency_site` with the matching registry row. The security contact email column is dropped and never stored in the DB.
4. **Wikidata isn't used:** its robots.txt disallows `/sparql` on query.wikidata.org and `/w/api.php` on www.wikidata.org (checked 2026-12-04). Only entity pages are allowed, and those need an ID that can't be found without search.

### D4. Seed URLs
Each seed URL the user gives is classified **without fetching it**, from its URL shape:
- `…/rest/services/…` → `arcgis_service`
- file extension → `seed_file`
- otherwise → `seed_page`

Seeds skip the government-domain rule but still go through robots.txt and the terms check (05 §3).

### D5. Site maps
For each accepted agency site and seed page host, up to `DISCOVERY_MAX_SITES` (default 8, county sites first):
1. **Request:** GET `robots.txt`. The robots gate already does this, and the file's `Sitemap:` lines are read.
2. **Request:** GET each sitemap, or `/sitemap.xml` if none is listed. Sitemap indexes are followed to depth 2, with at most 20 sitemap files per site.
3. **Filter:** sitemap URLs whose path or title matches the well keyword list (`well`, `groundwater`, `water-level`, `aquifer`, `environmental-health`, `private-well`, `permit`, `gw-1`, `records`, `laserfiche`, `weblink`) are kept:
   - HTML pages become browser work items
   - file URLs become download work items
4. **Never fetched here:** HTML pages, including homepages. They're left to the browser approach, so the same URL is never requested twice in a run.

### D6. Terms check (per accepted host)
1. **Find a terms page:**
   - **County and state sites:** the sitemap is searched for a page whose path or title matches `terms|disclaimer|policies|legal|privacy`. If none is found, the browser approach looks for one on the homepage before it crawls that site (B1 step 1).
   - **ArcGIS items:** the item's `licenseInfo` text is checked instead.
2. **Request:** the terms page found is fetched once, as plain text.
3. **Scan:** the text is searched for wording that prohibits automated access.
4. **Stored:** the decision on the `discovered_sources` row. It's one of `auto_gov`, `auto_gov_no_terms_found`, `seed`, `linked_from_gov`, `skipped:TERMS_PROHIBITED` or `skipped:NOT_GOVERNMENT`, and it keeps the evidence snippet.

## 3. API approach (`acquisition_method = api`)

### A1. USGS Water Data OGC API (`us.usgs.ogc`)
1. **Robots check:** robots.txt for `api.waterdata.usgs.gov` is checked against the entry URL. It currently disallows `/ogcapi/*/collections/*/items*`.
2. **Stored:** the source is skipped with `ROBOTS_DISALLOWED` and the full robots.txt rule in the log. No data request is sent.
3. **Each run:** re-checks the rule, so the source starts working if USGS changes robots.txt.

**Today:** the same.

### A2. USGS WaterServices (`us.usgs.waterservices`)
1. **Request:** GET `/nwis/site/?format=rdb&countyCd=<geoid>&siteType=GW&siteOutput=expanded&siteStatus=all` (tab-separated text) → wells. County assignment: `api_county_filter`.
2. **Request:** GET `/nwis/dv/?format=json&countyCd=<geoid>&siteType=GW&siteStatus=all&parameterCd=<level codes>&startDT=1900-01-01` → daily water levels.
3. **Stored:** raw RDB and JSON, wells, water levels.

**Today:** the same. The service is being retired in early 2027.

### A3. NGWMN (`us.usgs.ngwmn`)
1. **Request:** GET the NGWMN WFS (`www.usgs.gov/apps/ngwmn/geoserver/wfs`) as JSON with the county bounding box.
2. **Filter:** client-side on `STATE_CD`/`COUNTY_CD` → wells. County assignment: `record_county_field`.
3. **Request:** for each well that has level data, GET `ngwmn_cache/direct/flatXML/waterlevel/<agency>/<site>` → water levels. Each well is one work item, so a stopped run resumes at the next well.
4. **Stored:** raw JSON and XML, wells, water levels.

**Today:** the same, as one task without per-well work items.

### A4. ArcGIS layers (`arcgis.layers`), generic for any discovered map or feature service
Each discovered `arcgis_service` is one work item.
1. **Request:** GET `<service>?f=json` to list its layers and tables.
2. **Request:** for each layer, GET `<layer>?f=json` to read its fields, geometry type, `maxRecordCount`, capabilities and `supportsPagination`.
3. **Classify the layer** from field-name and title vocabularies (02 §5) as `wells`, `water_levels`, `water_quality` or `not_relevant`. Layers that aren't relevant are logged and skipped.
4. **Choose a county filter**, in this order:
   1. a county field, compared with the county name or FIPS (`where=<field>='<value>'`) → `record_county_field`
   2. otherwise a spatial filter with the county polygon (`geometry=<polygon>&geometryType=esriGeometryPolygon&inSR=4326&spatialRel=esriSpatialRelIntersects`) → `point_in_polygon`, confirmed client-side
   3. if the polygon is unavailable, the bounding box (`esriGeometryEnvelope`) plus client-side point-in-polygon
5. **Request:** GET `<layer>/query` with:
   - that filter
   - `outFields=*`, `returnGeometry=true`, `outSR=4326`, `orderByFields=<objectIdField>`, `f=json`
   - `resultOffset`/`resultRecordCount` at the layer's maximum page size
   
   The cursor (the offset) is saved after each page.
6. **Map fields** generically with the field vocabularies:
   - each mapped field is noted in `field_sources_json`
   - unmapped fields go to `extra_json`
   - personal fields (owner, address, phone, email, by name and value pattern) are removed
7. **Hand-offs:** related tables with water-level or quality rows (`relationships` in the layer info) are queried the same way.
8. **Stored:** wells, water levels and water quality with `source_id = arcgis:<host>/<service path>/<layerId>`, plus raw JSON pages.

**Today:** three fixed NC DEQ layers and one fixed Mecklenburg layer. All four are removed in v0.2, and discovery is expected to find them (08 §3).

## 4. Download approach (`acquisition_method = download`)

### F1. Water Quality Portal files (`us.wqp`)
1. **Request:** GET `/data/Station/search?statecode=US:<st>&countycode=US:<st>:<co>&siteType=Well&mimeType=csv&zip=yes` → a zip with a CSV → wells. County assignment: `api_county_filter`.
2. **Request:** GET `/data/Result/search?<same filter>&dataProfile=narrowResult&mimeType=csv&zip=yes` → water quality in the older format.
3. **Request:** GET `/wqx3/Result/search?<same filter>&dataProfile=narrow&mimeType=csv&zip=yes` → water quality in WQX3, with rows already in the older format removed.
4. **Stored:** each zip file as a download, plus the records parsed from it. `raw_locator` is the row number.

**Today:** the same requests without `zip=yes`, run as one task.

### F2. ArcGIS file items (`arcgis.files`)
Each discovered `arcgis_file` is one work item.
1. **Request:** GET `sharing/rest/content/items/<id>/data`, streamed to disk with the per-file size cap.
2. **Parse:**
   - **CSV and Excel:** the first sheet. The well, level or quality kind is detected from the headers, and county assignment comes from county columns or coordinates.
   - **GeoJSON:** features.
   - **Zip:** the CSV or GeoJSON inside it.
   - **Shapefile and File Geodatabase:** stored as files only, with no records in v0.2.
3. **Stored:** the original file (kind `data_file`), plus records with `field_sources_json` from the header mapping.

**Today:** not built.

### F3. Website files (`web.files`)
Work items come from site maps (D5), seed file URLs (D4) and browser hand-offs (B1, B2).
1. **Request:** GET the file URL once, streamed to disk with the per-file size cap. The content type and file signature decide how it's handled.
2. **Parse:**
   - **CSV, Excel, GeoJSON and zip:** parsed as in F2.
   - **PDF, TIFF, JPEG and PNG:** stored as documents. `kind` is guessed from the link text, title and URL: `driller_report` for GW-1 or well completion forms, `well_log`, `map` or `other`. Documents have no OCR.
3. **Driller reports:** a document classed as a driller report also creates a `driller_reports` row that links to it. Its fields are filled only from link text and page context.
4. **Stored:** the original file, document rows, and records parsed from tables. County assignment uses county columns or coordinates. Otherwise it's `publisher_jurisdiction` when the file came from the county's own site.

**Today:** only the NC DWR well-table CSV, found by a fixed page. That collector is removed.

## 5. Browser approach (`acquisition_method = browser`, Playwright)

All browser work uses one headless Chromium per run, with one isolated context per site. Every top-level navigation goes through the same gates as HTTP, and pages are checked for a CAPTCHA or login wall after every navigation (05 §7–8).

### B1. Agency website browser (`web.browser`)
Each accepted `agency_site` or `seed_page` is one work item.
1. **Navigate** to the homepage and wait for DOM content plus the first network quiet period, capped at 15 s.
   - If D6 found no terms page in the sitemap, the browser reads the homepage links for one, fetches it, and scans it before going further.
   - A prohibition stops the site as `TERMS_PROHIBITED`.
2. **Collect links** from the rendered DOM. Each link is scored with the well keyword list, and links that leave the site are dropped. Links to subdomains of the registered domain count as the same site.
   - An ArcGIS REST service link becomes an API work item (`linked_from_gov`).
   - A document-archive link (detected as in B2) becomes a B2 work item.
   - Any other off-site link is dropped and counted.
3. **Visit pages** best-first, by link score, up to `BROWSER_MAX_DEPTH` (default 3) and `BROWSER_MAX_PAGES_PER_SITE` (default 60). Sitemap pages from D5 are queued first. On each page:
   1. **Tables:** HTML tables whose headers match the well, level or quality vocabularies are parsed into records. `raw_locator` is the table index and row, and the rendered HTML is saved as the raw file.
   2. **Captured JSON:** XHR and fetch responses the page loads itself, on the same site, are captured.
      - JSON that looks like ArcGIS REST data adds its service as an API work item.
      - JSON arrays of well-like objects become records, with the captured response saved as raw.
   3. **File links** (csv, xlsx, xls, zip, pdf, tif, jpg, png, geojson, kml) become download work items, carrying the link text and page URL as context.
   4. **Search forms:** a page's public search form can be filled with the county name and "well". This is allowed only when the form has a single text field, has no password field, and isn't behind a login. Results pages are processed like any other page.
4. **Stored:** rendered HTML snapshots and captured JSON as raw files, the records from tables and JSON, and the hand-off work items.

**Today:** not built.

### B2. Document archives (`web.archive`)
This collector handles archives detected at run time, from B1 links, sitemap URLs or seeds. In v0.2 it supports **Laserfiche WebLink**, detected from the page itself (the generator meta tag, the "Laserfiche WebLink" footer, or `/WebLink/` paths), never from a host list.
1. **Navigate** to the repository's browse page or start page.
2. **Search, if the archive has a public search box:** run searches for `"<County> County" well`, `GW-1 "<County>"` and `"well construction" "<County>"`.
3. **Browse otherwise:** open folders whose names match the county name or well keywords, breadth-first, up to `ARCHIVE_MAX_FOLDERS` (default 200).
4. **Read each result row's metadata:** entry name, template fields such as county, permit or well number, date and document type, and page count.
   - Rows whose metadata names the county are kept with `archive_metadata`.
   - Rows found only by the county-name search are kept with `search_context` and low county confidence.
5. **Download each kept entry** with the viewer's download or "electronic file" control. The browser's download event is captured, and the original file (PDF or TIFF) is saved through the document sink. Downloads count against the browser approach's download budget.
6. **Stored:**
   - **`documents` row:** original filename, content type, size and SHA-256, plus the archive path and metadata
   - **`driller_reports` row:** when the entry is a well completion or GW-1 type, filled only from metadata fields, with `field_sources_json` naming them
   - **raw HTML:** of the listing pages

This is the planned way to close the GW-1 driller-report gap, if the state archive that discovery finds holds those records (08 §2).

**Today:** not built.

## 6. Budgets: how the approaches share a run

- **Run budget:**
  - `RUN_MAX_DURATION_MS`: default 90 min, including discovery
  - `RUN_MAX_RECORDS`: default 600,000
  - `RUN_MAX_DOWNLOADS`: default 900 stored files
  - `RUN_MAX_BYTES`: default 6 GiB
- **Equal split:** every selected approach (all three by default) gets an equal share of the records, downloads and bytes, so each gets one third.
- **Time:** the approaches run at the same time for the whole collection window. Time is shared as **request capacity**:
  - the global limit of requests in flight (`RUN_MAX_INFLIGHT`, default 6) is split equally, so each approach gets 2
  - each host's request queue serves approaches round-robin
  
  So no approach can use up a host or the run's request slots while the others wait.
- **Reaching a share:** an approach that reaches its share pauses as `waiting_budget`. When another approach finishes, its unused records, downloads, bytes and request slots are divided equally among the approaches still running or waiting, and waiting approaches continue. No approach ever gets less than its equal share.
- **End of the window:** every approach stops. Unfinished work items stay `pending`, and the summary shows each approach's budget use.

## 7. Stop and resume

- **Stop** (UI button, CLI `runs stop`, or Ctrl+C in the CLI):
  1. no new requests start
  2. requests already in flight finish
  3. each work item saves its cursor
  4. the run becomes `stopped`
- **Resume** (UI button or CLI `runs resume <id>`) works for runs that are `stopped` or `interrupted` (left behind when the process crashed):
  1. reload the visited set from `page_visits`
  2. reload budget use from the counters
  3. reset `running` work items to `pending`, keeping their cursors
  4. continue
- **No repeated discovery:** discovery isn't repeated, because the `discovered_sources` rows are reused.
- **No duplicate records:** records are upserted on `(run_id, source_id, acquisition_method, source_record_id)` and their measurement keys, so a page processed again doesn't duplicate records.
- **Day folder:** a resumed run keeps its original day folder and `collection_day`, even when it's resumed on a later date. The log records each stop and resume with timestamps.

## 8. Validation runs (2026-12-05)

Two counties were collected with the same build and no county-specific code or configuration (`test/no-hardcoded-hosts.test.ts` enforces this). Each run had a 45-minute budget, all three approaches, and equal shares (200,000 records each).

| Run | County | Active | API | Browser | Download |
|---|---|---|---|---|---|
| `20261205024903-35cd1475` | Mecklenburg, NC | 25 min (all work done) | 12,206 wells · 6,059 levels · 768 quality | 0 records; 6 sites visited, files and services handed off | 322 wells · 57,018 quality · 1 file |
| `20261205020359-7f0977cc` | Wake, NC | 45 min (truncated at the budget) | 74,621 wells · 60,080 levels | 0 records; 6 sites visited, files and services handed off | 7,986 wells · 6,007 quality |

**Sources found at run time:**
- **Mecklenburg:** the county's Private Wells layer (11,787 wells, assigned to the county by point-in-polygon); USGS WaterServices (322); NGWMN (1 well, 6,059 levels); NC DWR monitoring-network and PFAS layers; NURE uranium groundwater data (644 quality results); Public Water Supply sources (89); the Water Quality Portal.
- **Wake:** the county's Septic and Well Points layer (66,434 points); USGS WaterServices (7,986 wells, 50,787 levels); NGWMN (9,293 levels); NC DWR sampled wells (46); the Water Quality Portal.

**Duplicates:** both copies are kept and flagged. In Wake, the 7,986 USGS sites from WaterServices (API) and from WQP (download) match by ID. Row-number fallback IDs such as `OBJECTID:110` are never used as shared identifiers.

**What the rules kept out:**
- **robots.txt:** `api.waterdata.usgs.gov` (OGC API) and `maps.wake.gov` (the Wake County Wells geoprocessing service) disallow crawling. When `www.usgs.gov/robots.txt` or `waterservices.usgs.gov/robots.txt` timed out, the source was skipped for that run, so earlier runs of the same day lack NGWMN or WaterServices.
- **Login and CAPTCHA:** token-protected ArcGIS services were skipped. A CAPTCHA on a single page skips only that page; a challenge wall stops the site. Neither is ever solved.
- **Blocked sites:** `deq.nc.gov` answers the crawler with 403, so its document archives were not opened. No Laserfiche WebLink archive that allows crawling was found for either county, so there are no driller reports yet.
- **Browser records:** the county and state websites hold no well tables or JSON. The browser's contribution is the files and services it finds and hands to the other approaches; those records count under the approach that collects them.

**Bugs these runs exposed (all fixed and tested):**
- a page that never settled hung the browser for 40 minutes; every page step now has a deadline, and each site has a time cap
- a homepage redirecting to another county domain made the whole county site look off-site
- unrelated PDFs (pool safety, sanitation rules) were stored as documents
- a newsletter CAPTCHA ended an entire site crawl
- a geology polygon layer was read as well-quality data
- row-number IDs produced false duplicate flags
