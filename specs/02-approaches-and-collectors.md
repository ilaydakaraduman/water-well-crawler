# 02 — Approaches, Collectors & Discovery

v0.2 replaces the v0.1 `StateAdapter` design. There are no state or county adapters any more. Sources are found at run time (09 §2), and collectors are generic.

## 1. Concepts

- **Approach:** one of the three ways of acquiring data. Each approach has its own collectors, work queue, request slots and budget share (09 §6).

  | Approach | `acquisition_method` | What it does |
  |---|---|---|
  | Public API | `api` | Calls documented query APIs and pages through their JSON, XML or tab-separated responses |
  | Browser navigation | `browser` | Drives headless Chromium (Playwright) through websites and document archives |
  | File downloads | `download` | Fetches whole files (CSV, Excel, zip, GeoJSON, PDF, images) and parses or stores them |

- **Collector:** code that handles one kind of work item for one approach, for example `arcgis.layers` or `web.archive`. A collector never names a county, a state agency or any host other than the nationwide services (§6).
- **Discovered source:** a source found at run time, such as an ArcGIS service, an ArcGIS file item, an agency website, a document archive, or a seed URL. It is stored in `discovered_sources` with its evidence and terms decision.
- **Source:** the unit that records are grouped under (`source_id`). National services have fixed IDs (`us.wqp`). Discovered sources get IDs derived from the resource:
  - `arcgis:<host>/<service path>/<layerId>`
  - `arcgis-item:<itemId>`
  - `web:<registered domain>`
  - `archive:<host>/<repository>`
  - `file:<host>/<path>`
- **Work item:** one unit of persisted work: a national query, an ArcGIS service, a file URL, a website, or an archive search. Work items make budgets, fairness and resume possible.

## 2. Collector catalogue

| Approach | Collector ID | Kind of work item | Data kinds |
|---|---|---|---|
| api | `us.usgs.ogc` | national (robots check only, skipped today) | wells, water levels |
| api | `us.usgs.waterservices` | national query | wells, water levels |
| api | `us.usgs.ngwmn` | national query, plus one item per well for levels | wells, water levels |
| api | `arcgis.layers` | one `arcgis_service` | wells, water levels, water quality |
| download | `us.wqp` | three national file queries | wells, water quality |
| download | `arcgis.files` | one `arcgis_file` item | wells, water levels, water quality, data files |
| download | `web.files` | one file URL | records from tables, documents, driller reports |
| browser | `web.browser` | one website or seed page | records from tables and JSON, plus hand-offs |
| browser | `web.archive` | one document archive | documents, driller reports |

Discovery (`discovery.*`) isn't an approach. It runs before them with its own cap (09 §2).

## 3. Types (TypeScript, normative)

```ts
export type Approach = 'api' | 'browser' | 'download';
export type DataKind = 'wells' | 'water_levels' | 'water_quality' | 'driller_reports' | 'documents';

export type CountyAssignment =
  | 'api_county_filter'      // the service filtered by county code or FIPS on the server
  | 'record_county_field'    // the record's own county name or FIPS field matched
  | 'point_in_polygon'       // coordinates inside the Census county polygon
  | 'publisher_jurisdiction' // no location; the publisher is the county's own government site
  | 'archive_metadata'       // archive metadata or folder names the county
  | 'search_context'         // found by searching the county name only (low confidence)
  | 'seed_assumed';          // from a user seed URL with no other evidence (low confidence)

export interface CountyRef {
  stateFips: string; stateCode: string; stateName: string;
  countyFips: string; geoid: string; name: string; fullName: string;
  lat: number; lon: number;                 // from the bundled list
  boundary?: GeoJSON.MultiPolygon;          // fetched at run time (D1); may be missing
  bbox?: [number, number, number, number];
}

export interface DiscoveredSource {
  id: string;                               // e.g. "arcgis:services2.arcgis.com/abc/Wells/MapServer"
  kind: 'arcgis_service' | 'arcgis_file' | 'agency_site' | 'document_archive' | 'seed_page' | 'seed_file' | 'site_file';
  url: string;
  title?: string;
  publisher?: string;                       // org name from the catalog or registry
  discoveredBy: 'tigerweb' | 'arcgis_catalog' | 'arcgis_webmap' | 'dotgov_registry' | 'seed' | 'sitemap' | 'link';
  evidence: object;                         // query, score, registry row (minus contact email), linking page
  approach: Approach;
  termsDecision: 'auto_gov' | 'auto_gov_no_terms_found' | 'seed' | 'linked_from_gov'
               | `skipped:${SkipReason}`;
  termsEvidence?: string;
}

export interface WorkItem {
  id: number;
  runId: string;
  approach: Approach;
  collectorId: string;
  key: string;                              // unique per run, e.g. the normalized target URL
  payload: object;                          // what the collector needs (URL, layer info, link context)
  discoveredSourceId?: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'truncated';
  cursor?: object;                          // e.g. { offset: 4000 } for a paged layer
  reasonCode?: SkipReason; reasonDetail?: string;
}

export interface Collector {
  id: string;
  approach: Approach;
  name: string;
  dataKinds: DataKind[];
  /** Only for national collectors: work items to create for every run. */
  plan?(county: CountyRef): Array<Pick<WorkItem, 'key' | 'payload'>>;
  /** Process one work item. Must save its cursor through ctx.checkpoint() between pages and honour ctx.signal. */
  run(item: WorkItem, ctx: CollectorContext): Promise<{ notes?: string[] } | void>;
}
```

## 4. CollectorContext (provided by the core)

```ts
export interface CollectorContext {
  run: { id: string; collectionDay: string; startedAt: string; options: RunOptions };
  county: CountyRef;
  approach: Approach;
  collector: { id: string; name: string };
  source: { id: string; name: string; publisher?: string };   // the item's source
  signal: AbortSignal;                      // stop, run deadline, approach budget
  http: PoliteHttp;                         // all HTTP, gated (05)
  browser?: BrowserAccess;                  // browser approach only
  records: RecordSink;                      // attaches provenance and approach, checks the county, removes personal fields
  documents: DocumentSink;
  handOff(approach: Approach, collectorId: string, item: { key: string; payload: object }): void;
  checkpoint(cursor: object): void;
  vocab: FieldVocabulary;                   // §5
  geo: { inCounty(lat: number, lon: number): boolean | undefined };
  progress: ProgressReporter;
  log: ScopedLogger;
}

export interface RecordSink {
  well(r: WellInput, prov: RecordProvenance): void;
  waterLevel(r: WaterLevelInput, prov: RecordProvenance): void;
  waterQuality(r: WaterQualityInput, prov: RecordProvenance): void;
  drillerReport(r: DrillerReportInput, prov: RecordProvenance): void;
}

export interface RecordProvenance {
  meta: FetchMeta;                          // source_url, retrieved_at, raw_ref
  rawLocator?: string;                      // "row:17", "feature:203", "table:2/row:9", "/features/5"
  fieldSources: Record<string, string>;     // canonical field → original field path
  county: { method: CountyAssignment; detail: string };
}

export interface BrowserAccess {
  newPage(): Promise<GatedPage>;
}
export interface GatedPage {
  goto(url: string): Promise<FetchMeta>;                    // visited, robots, host and rate gates
  captureJson(match: (url: string) => boolean, during: () => Promise<void>): Promise<Array<{ url: string; data: unknown; meta: FetchMeta }>>;
  snapshot(): Promise<FetchMeta>;                           // saves rendered HTML as a raw file
  fillSearch(selector: string, text: string): Promise<FetchMeta>;  // only single-text-field public forms (05 §7)
  download(trigger: () => Promise<void>, link: DocumentLink): Promise<string>;  // captures the download event, returns document id
  page: import('playwright').Page;          // read-only DOM queries; navigation only via goto/fillSearch
  close(): Promise<void>;
}
```

The sink rejects a record without `fieldSources` or `county`. Collectors can't forget provenance or county assignment.

## 5. Generic field vocabulary (`src/collectors/shared/vocab.ts`)

Discovered layers and files have no fixed schema, so mapping uses vocabularies of field names. These are generic hydrology terms, not county data.

- **Identifiers:** `well_id`, `wellid`, `site_no`, `station`, `permit`, `permit_no`, `facility_id`, `gw1`, `objectid` (last resort)
- **Location:** `lat`, `latitude`, `y`, `lon`, `long`, `longitude`, `x`, plus the geometry
- **Depth:** `depth`, `well_depth`, `total_depth`, `td`, `depth_ft`, `welldepth`. A unit is detected from a `_m` or `_ft` suffix, or from the layer's metadata.
- **Construction:** `casing_depth`, `casing_diameter`, `diameter`, `screen_top`, `screen_bottom`, `yield`, `gpm`, `date_drilled`, `completion_date`, `driller`, `contractor`
- **Water level:** `dtw`, `depth_to_water`, `water_level`, `static_level`, `wl_elev`, `measurement_date`
- **Quality:** `parameter`, `analyte`, `characteristic`, `result`, `value`, `units`, `sample_date`, `detection_limit`
- **County:** `county`, `county_name`, `cnty`, `county_fips`, `fips`, `geoid`
- **Personal (removed):** `owner`, `owner_name`, `name_of_owner`, `address`, `street`, `site_address`, `mailing`, `phone`, `email`, `parcel_owner`, plus value patterns for email addresses and phone numbers

**Layer and file classification:** a layer or file is classified as wells, water levels or water quality when its title or fields score above a threshold on these terms. Ties and low scores → `not_relevant`, which is logged with the scores.

## 6. Rules for implementers

1. **Only nationwide hosts in code.** A collector may name only these hosts:
   - USGS: `api.waterdata.usgs.gov`, `waterservices.usgs.gov`, `www.usgs.gov`
   - Water Quality Portal: `www.waterqualitydata.us`
   - ArcGIS catalog: `www.arcgis.com`, `hub.arcgis.com` (optional)
   - .gov registry: `raw.githubusercontent.com`, path `/cisagov/dotgov-data/` only
   - Census: `tigerweb.geo.census.gov`

   Every other host comes from discovery or seeds at run time. The test in 07 §1 enforces this.
2. **No place-specific data in code.** The only reference data allowed is `src/geo/counties.json` (states and counties with FIPS codes). Code may not contain county names, state agency names, GEOID literals or service paths for a specific place.
3. **Platform detection by content, not host.** A Laserfiche WebLink archive or an ArcGIS REST service is recognized from URL path shapes (`/rest/services/`, `/WebLink/`) and page markers, never from a list of hosts.
4. **Provenance and county are required on every record** (§4). Records that fail the county check are dropped and counted as `out_of_area`, with one exception: documents kept with `search_context`.
5. **One URL, one request per run.** If a URL is already fetched, the second collector gets a cache hit and must not emit records again from the same response. The first collector already did.
6. **Checkpoint between pages** and check `ctx.signal` between pages and records. The core enforces stop, the deadline and the approach budget through the signal.
7. **No side channels:** no `fetch`, `fs`, `process.env` or `playwright.launch` under `src/collectors/**`. Everything goes through the context.
8. **Hand-offs, not detours.** A collector that finds work for another approach hands it off. For example, the browser finds a CSV link and hands it to `web.files`. It doesn't do that work itself, except for archive downloads that need the browser session (B2).

## 7. Adding a collector

1. Create `src/collectors/<approach>/<name>.ts`, exporting a `Collector`.
2. Register it in `src/collectors/registry.ts`.
3. Add generic fixtures with no real county data, and add it to the conformance suite (07 §4).
4. Describe its request sequence in [09-how-it-works.md](09-how-it-works.md).
