# 08 — Source Catalog (v0.2)

In v0.2 the code names **only nationwide services** (§1, §2). County and state sources are found at run time (09 §2). §3 lists what discovery should find for Mecklenburg County, NC. It's used as a validation target in the live smoke test and is **never** used in application code. Appendix A keeps the v0.1 Phase 0 results.

Checks were made with the crawler's User-Agent. Terms decisions are a quick desk review, not legal advice.

## 1. Nationwide data services (allowed in code)

| ID | Approach | Host | robots.txt | Terms | Notes |
|---|---|---|---|---|---|
| `us.usgs.ogc` | api | `api.waterdata.usgs.gov` | **Disallows** `/ogcapi/*/collections/*/items*` and `/samples-data/*` | Public domain | Skipped each run with `ROBOTS_DISALLOWED`. See §4: ask USGS |
| `us.usgs.waterservices` | api | `waterservices.usgs.gov` | 404, so allowed | Public domain | Sites (RDB) and daily values. Retiring in early 2027 |
| `us.usgs.ngwmn` | api | `www.usgs.gov` (`/apps/ngwmn/…`) | No rule applies | Public domain | WFS sites, plus a flatXML water-level file per well |
| `us.wqp` | download | `www.waterqualitydata.us` | `/data/…` and `/wqx3/…` allowed; root `/Station` and `/Result` disallowed | Public domain | Station and Result CSV files with `zip=yes`. Moved to the download approach in v0.2 |

## 2. Nationwide discovery services (allowed in code)

robots.txt checked 2026-12-04.

| Service | Host / path | robots.txt | Used for | Notes |
|---|---|---|---|---|
| Census TIGERweb | `tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer` | 200, query path allowed | D1 county boundary | The layer is chosen by name ("Counties") at run time. `f=geojson` and the generalization parameter need checking in Phase 0b |
| ArcGIS Online catalog | `www.arcgis.com/sharing/rest/search`, `/content/items/<id>`, `/content/items/<id>/data`, `/portals/<orgId>` | `User-agent: *` with no disallow → allowed, no crawl delay | D2 catalog search, web map layers, file item downloads (F2), org info | Esri's terms for anonymous use of public content: **to review in Phase 0b** |
| ArcGIS Hub search | `hub.arcgis.com/api/…` | Allowed, but **`Crawl-delay: 60`** | Optional fallback for D2 | Off by default (`DISCOVERY_USE_HUB=false`) because of the 60 s delay |
| .gov registry (CISA) | `raw.githubusercontent.com/cisagov/dotgov-data/main/current-full.csv` | 404, so allowed | D3 official county and state domains | Columns: domain name, domain type, organization name, suborganization name, city, state, security contact email. The email column is dropped. Only second-level `.gov` domains are listed, so state agency subdomains (e.g. `deq.<state>.gov`) are reached through links and sitemaps from the state domain |
| Wikidata | `query.wikidata.org/sparql`, `www.wikidata.org/w/api.php` | **Disallowed** for `*` | Not used | Only `Special:EntityData/<Q>.json` is allowed, and finding the Q-ID needs search, which is disallowed. Re-check if robots.txt changes |

### Phase 0b results (2026-12-04)

| Check | Result | Consequence for the implementation |
|---|---|---|
| TIGERweb county polygon | The service lists many vintages. The first layer named `Counties` (id 1) answers `where=GEOID='37119'&outSR=4326&maxAllowableOffset=0.001&f=geojson` with a 2 KB `Polygon`, plus `GEOID` and `NAME` | Pick the first layer named `Counties`. Accept `Polygon` and `MultiPolygon` |
| ArcGIS search | Water terms AND (`"<County> County"` OR `"<State>"`) with a `bbox` gives about 500 hits per county. Relevant hits appear among them: Mecklenburg Private Wells, the NC DWR monitoring network with its quality and PFAS layers, NURE; for Wake, "Septic and Well Points" and "Wake County Wells". Many are irrelevant (boundaries, traffic stops) | Rank by water terms in title and tags, keep the top 25 services, and confirm relevance from layer fields (09 A4 step 3) |
| ArcGIS org | Search results don't include `orgId`. `services*.arcgis.com/<orgId>/…` URLs contain it, and `portals/<orgId>` returns `name` (e.g. "NC Dept. of Environmental Quality", "Wake County", "City of Charlotte"). `accessInformation` often names the agency | Government check order: `.gov` service host → org name from portal info → `accessInformation` text |
| ArcGIS item links | Descriptions of the NC DWR items link to `www.deq.nc.gov` pages | Accepted government items add linked `.gov` hosts as `agency_site` candidates (`discoveredBy: arcgis_item_link`) |
| .gov registry | 17,207 rows. Fields contain quoted commas, so it needs a real CSV parser. Domain types are `County` and `State or territory` (not `State`). Matches: Mecklenburg → `mecklenburgcountync.gov`, `mecknc.gov`; Wake → `wakecountync.gov`, `wake.gov`; Franklin OH → `franklincountyohio.gov`. NC state rows (85) ranked by keywords include `ncdenr.gov` and `nconemap.gov`. The state portal `nc.gov` is a row of its own | Always include the state portal `<st>.gov` when it exists, since agency subdomains such as `deq.nc.gov` hang off it. Rank down health, Medicaid and cultural-resources rows |
| Unreachable domains | `ncdenr.gov` and `www.ncdenr.gov` time out | Connection failures end that site's work item with a reason. They aren't fatal |
| DEQ website | `www.deq.nc.gov` robots.txt allows content paths and lists a sitemap index (2 pages, 7,299 URLs, 118 match well keywords). The GW-1 page links to `ncwater.org`, which isn't a government domain | `ncwater.org` (NC DWR's own site) is only reachable as a seed URL. The v0.1 monitoring-network CSV is therefore expected to be **missing** unless given as a seed |
| DEQ Laserfiche archive | `edocs.deq.nc.gov/WaterResources/` returns 200 with the title "Laserfiche WebLink", but `/robots.txt` resets the connection every time (3 tries) | Under 05 §2, robots.txt that can't be fetched means everything is disallowed. The archive is skipped as `ROBOTS_DISALLOWED` (robots.txt unavailable). The archive collector is tested against synthetic fixtures. Ask DEQ to fix robots.txt (§4) |
| Esri terms | Desk review: public items are served anonymously through the documented REST API. Each item's `licenseInfo` carries the owner's terms (e.g. Mecklenburg: accuracy disclaimer, no prohibition) | Scan `licenseInfo` per item (05 §3.2). Not legal advice |

## 3. Expected findings for Mecklenburg County, NC (validation target only)

These are the sources the v0.1 demo had hardcoded. The v0.2 live smoke test (07 §6) reports which of them discovery found and by which route. Missing ones point to discovery gaps to fix in a generic way, never by adding hosts to the code.

| v0.1 source | Expected discovery route | Approach |
|---|---|---|
| Mecklenburg PrivateWells MapServer (11,790 points) | D2 catalog search ("wells" + county) or a link from the county's .gov site (D3 → B1 → `linked_from_gov`) | api (`arcgis.layers`) |
| NC DEQ groundwater quality layers (`all_gw_parameters`, `gw_pfas_data_2024_01_05`, `nure_nc`) | D2 catalog search ("groundwater" + state) or the web map's operational layers | api (`arcgis.layers`), county by field or polygon |
| NC DWR monitoring-network well table (CSV) | D3 state domain → sitemaps and links → CSV file link | download (`web.files`) via browser hand-off |
| NC DWR per-well water levels (embedded in detail pages) | Browser visits detail pages found by link | browser (`web.browser`) only if the levels appear as a table or JSON. Embedded JS arrays aren't parsed generically, so this is expected to be **missing** in v0.2 (§4) |
| State Laserfiche archive (GW-1 candidate) | Link from the state environmental agency's site → B2 detection by page markers | browser (`web.archive`) |
| Mecklenburg Accela Citizen Access | Link from the county site | Not collected. Accela needs multi-field forms (§4) |

## 4. Gaps, follow-ups and future work

- **Ask USGS about API access.** `us.usgs.ogc` stays skipped because robots.txt disallows its data paths. Ask USGS whether automated use of the documented API is allowed despite that rule, and record the answer here before enabling it. This matters because WaterServices retires in early 2027.
- **Ask NC DEQ about `edocs.deq.nc.gov/robots.txt`.** It resets the connection, so the crawler treats the archive as disallowed. If DEQ serves a robots.txt that allows it, the archive collector will use it without code changes.
- **Document archives other than Laserfiche WebLink.** These include Accela Citizen Access, OnBase, generic file indexes, and Laserfiche WebLink in other versions. They need multi-field forms or per-product handling, so they're future work. Any adapter must detect the platform by content, not by host.
- **Water levels embedded in scripts.** The v0.1 NC parser read `var wlvall = "…"`. A generic version could detect parallel date and value arrays in captured page data. It's listed as future work rather than a place-specific parser.
- **Shapefile and File Geodatabase parsing.** v0.2 stores these files without parsing them.
- **Esri terms review.** ArcGIS Online anonymous API use is to be reviewed in Phase 0b, before the implementation relies on it.
- **OCR of driller reports.** Out of scope, as before.

## Appendix A — v0.1 Phase 0 results (2026-11-04, historical)

These are the sources the v0.1 demo hardcoded. The NC and Mecklenburg rows are removed from code in v0.2, and their data folder is archived as `data-v1/`.

| Source | Decision | robots.txt | Terms | Evidence / notes |
|---|---|---|---|---|
| `us.usgs.ogc` (OGC API) | **Skipped: `ROBOTS_DISALLOWED`** | `Disallow: /ogcapi/*/collections/*/items*` and `/samples-data/*` for `*` | Public domain | Every data path is disallowed. Stays registered, so each run re-checks robots.txt live and logs the skip. Needs a decision or USGS guidance before enabling. |
| `us.usgs.waterservices` (legacy site service) | **Usable** (added in Phase 0) | robots.txt returns 404, so allowed | Public domain | `/nwis/site/` returns 322 GW sites for 37119, with depth. Being decommissioned in early 2027. `/nwis/gwlevels/` is already retired (301 to a USGS blog post). `/nwis/dv/` responds, but with no GW series for 37119. |
| `us.wqp` | **Usable** | `/Station` and `/Result` are disallowed at the root; `/data/...` and `/wqx3/...` are allowed | Public domain (federal) | Station: 322 sites. Legacy `narrowResult`: about 56.9k results. WQX3 `narrow`: 94 rows. Activity IDs differ between the two, so WQX3 rows are de-duplicated on site, date, characteristic, fraction and value. |
| `us.usgs.ngwmn` | **Usable** | No rule applies to `/apps/ngwmn/` | Public domain | The documented SOS endpoint is gone (404). Sites: WFS `www.usgs.gov/apps/ngwmn/geoserver/wfs` with `bbox`. A `CQL_FILTER` request was blocked by CloudFront (403), so county filtering is done client-side on `STATE_CD`/`COUNTY_CD`. Levels: `ngwmn_cache/direct/flatXML/waterlevel/{agency}/{site}`, which the portal's cache exposes but the tip sheet doesn't document. `quality` and `log` flatXML paths return 404. |
| `nc.dwr.gwmb-network` | **Usable** | `/Data_and_Modeling/` and `/?page=536` are allowed for `*` (named AI bots are blocked; this crawler is not one of them) | `restricted`: nc.gov allows non-commercial copying with attribution, and doesn't address crawling | CSV download for active and inactive wells. Per-well water levels are embedded as JS arrays in `/?page=536`. `/gwquality/*` and `/GWadmin/*` are disallowed and not used. |
| `nc.dwr.gw-quality-map` | **Usable** | `services2.arcgis.com/robots.txt` returns 403, so allowed per 05 §2 | `restricted`: nc.gov terms; layers are public | The JS app wasn't needed: its webmap config names the layers. `all_gw_parameters` (85), `gw_pfas_data_2024_01_05` (80), `nure_nc` (644) for Mecklenburg, filtered by `County=`. |
| `nc.dwr.gw-other` | **Skipped: deferred** | Allowed | nc.gov terms | Geophysical logs, aquifer tests and hydrogeology have county lists, but weren't needed for the demo and weren't checked for Mecklenburg. |
| `nc.dwr.gw1-records` | **Unavailable: `NO_PUBLIC_ACCESS`** | n/a | n/a | No public GW-1 search confirmed. `edocs.deq.nc.gov/WaterResources` (Laserfiche) responds, but whether it holds GW-1 records is **not yet checked**. |
| `nc.county.37119.private-wells` | **Usable** | `Allow: /` for `*`, with `Content-Signal: search=yes,ai-train=no,use=reference` | `restricted`: no published terms found. The metadata says "general idea" only, not for legal or analytical use, and the robots.txt signal forbids AI training | 11,790 points, 2,000 per page. `Address` is treated as personal info. Points are address points or parcel centroids, and may overlap per permit type. |
| `nc.county.37119.accela` | **Future work, not built** | robots.txt returns 404, so allowed | `unreviewed` | Portal: `aca-prod.accela.com/Mecklenburg/Home.html`. See "Future work" below. |

Terms decisions above are a quick desk review, not legal advice.

### v0.1 follow-ups (superseded by §4)

- **Ask USGS about API access (later).** `us.usgs.ogc` stays skipped because robots.txt disallows its data paths. Ask USGS whether automated use of the documented API is allowed despite that rule, and record the answer here before enabling the source. The right contact still has to be found through the API docs; `gwdp_help@usgs.gov` is the NGWMN contact. This matters because the legacy service used instead is scheduled for decommissioning in early 2027. Every run re-checks robots.txt and logs the skip.
- **Mecklenburg Accela Citizen Access (`nc.county.37119.accela`): not built.** Needs a browser source (Playwright) and a terms review first. The county's notice mentions subsurface investigation permits and monitoring wells, so check whether it holds private-well driller reports.
- **State Laserfiche GW-1 portal (`edocs.deq.nc.gov/WaterResources`): not built.** The portal responds, but whether it publicly holds GW-1 records has not been checked. If it does, this could fill the driller-report gap and replace the `unavailable` status on `nc.dwr.gw1-records`. Needs its robots.txt and terms reviewed first.

**Mecklenburg results (run `20261104171959-2d30af9a`):** 12,485 wells, 13,003 water levels and 57,827 water quality rows, per source and not de-duplicated. `us.usgs.waterservices` and `us.wqp` list the same 322 USGS sites.
