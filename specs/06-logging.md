# 06 — Logging

v0.2 changes: day folders, totals per approach, discovery and terms decisions in the log, stop and resume sessions, and the process log is now required (it wasn't built in v0.1).

## 1. Outputs

| Artifact | Location | Purpose |
|---|---|---|
| Event log | `data/runs/<YYYY-MM-DD>/<runId>/log.jsonl`, plus the `log_events` table (info and above) | Full record of the run, across all its sessions |
| Summary (machine-readable) | `…/<runId>/summary.json`, plus `runs.summary_json` | End-of-run report. Rewritten at each stop and at finish |
| Summary (readable) | `…/<runId>/summary.md` | The same content, readable |
| Page visits | `page_visits` table | Every URL requested, with approach, channel and outcome |
| Discovery | `discovered_sources` table | Every candidate source, with its decision and evidence |
| Process log | `data/logs/app-YYYY-MM-DD.jsonl` | Server and CLI lifecycle (start, port, stop, crash), not tied to a run |

## 2. Event log

- **Fields on every line:** `time`, `level`, `runId`, `session`, `approach?`, `collectorId?`, `sourceId?`, `workItem?`, `event`, `msg`, plus fields specific to the event.
- **Levels:** `debug` for each request and cache hit, `info` for steps and statuses, `warn` for rejections, 404s, retries and robots blocks, `error` for failures. `LOG_LEVEL` (default `info`) controls what goes to SQLite. The JSONL file always captures `debug`.
- **Event names:**
  - **Run:** `run.start`, `run.stop_requested`, `run.stopped`, `run.resume`, `run.end`
  - **Discovery:** `discovery.step`, `discovery.candidate`, `discovery.accepted`, `discovery.rejected`, `terms.check`
  - **Planning and budgets:** `plan.workitems`, `budget.share`, `budget.waiting`, `budget.redistributed`
  - **Collection:** `workitem.start`, `workitem.handoff`, `workitem.end`
  - **Requests:** `http.request`, `http.retry`, `http.cache_hit`, `robots.fetch`, `robots.block`, `host.refused`
  - **Browser:** `browser.navigate`, `browser.form`, `browser.download`, `captcha.detected`
  - **Records and files:** `record.rejected`, `record.out_of_area`, `personal.removed`, `document.saved`
  - **End:** `limit.reached`, `match.done`
- **Skip messages** state the cause in full. Example: `Source skipped (ROBOTS_DISALLOWED): https://api.waterdata.usgs.gov/robots.txt disallows this URL, so it was not requested: …`. Discovery rejections name the rule and the evidence, for example `NOT_GOVERNMENT: org "Example Mapping LLC", website example.com`.

## 3. Run summary

### `summary.json`
```json
{
  "runId": "20261204143005-1a2b3c4d",
  "collectionDay": "2026-12-04",
  "county": { "geoid": "37119", "name": "Mecklenburg", "state": "NC" },
  "status": "completed_with_errors",
  "sessions": [ { "startedAt": "…", "endedAt": "…", "endReason": "stopped" }, { "startedAt": "…", "endedAt": "…", "endReason": "finished" } ],
  "activeMs": 4810000,
  "options": { "approaches": ["api", "browser", "download"], "seedUrls": [], "dataKinds": ["…"] },
  "discovery": {
    "countyBoundary": "ok",
    "candidates": 41, "accepted": 17, "rejected": { "NOT_GOVERNMENT": 12, "NOT_RELEVANT": 9, "TERMS_PROHIBITED": 1, "ROBOTS_DISALLOWED": 2 },
    "byKind": { "arcgis_service": 6, "arcgis_file": 2, "agency_site": 5, "document_archive": 1, "seed_page": 0 }
  },
  "approaches": [
    { "method": "api", "status": "completed",
      "budget": { "share": { "records": 200000, "downloads": 300, "bytes": 2147483648 }, "received": { "records": 41000 },
                  "used": { "records": 61230, "downloads": 0, "bytes": 51234567 }, "waitedMs": 0 },
      "totals": { "requests": 612, "wells": 12100, "waterLevels": 49130, "waterQuality": 0, "driller_reports": 0, "documents": 0 },
      "collectors": [
        { "collectorId": "us.usgs.ogc", "sourceId": "us.usgs.ogc", "status": "skipped", "reasonCode": "ROBOTS_DISALLOWED", "reasonDetail": "…" },
        { "collectorId": "arcgis.layers", "sourceId": "arcgis:…/0", "status": "completed", "records": { "wells": 11790 },
          "countyAssignment": { "point_in_polygon": 11790 }, "outOfArea": 0, "personalFieldsRemoved": 11790 }
      ] },
    { "method": "browser", "…": "…" },
    { "method": "download", "…": "…" }
  ],
  "totals": { "requests": 1840, "pagesVisited": 1712, "cacheHits": 31, "bytes": 81234567,
              "wells": 0, "waterLevels": 0, "waterQuality": 0, "drillerReports": 0, "documents": 0 },
  "wellMatches": { "run": { "exact_id": 61, "likely": 12, "possible": 30 }, "day": { "exact_id": 70, "likely": 15, "possible": 33 } },
  "appVersion": "0.2.0"
}
```

### `summary.md`
- **Header:** county, state, day, status, sessions and active time.
- **Discovery table:** what was found, accepted and rejected, by rule.
- **One table per approach:** collector and source rows, with status, pages, records per kind, documents, time and reason.
- **Budget table:** share, received, used and waiting time per approach.
- **Duplicate flags:** run and day.
- **Then:** failures, and the 10 most common warnings.

## 4. Counter definitions

- **requests:** network requests sent, every attempt counted, browser navigations included.
- **pagesVisited:** distinct URLs fetched with a successful response.
- **records:** rows accepted into the store, by kind.
- **downloads:** files stored as documents or data files.
- **rejected:** rows that failed validation.
- **outOfArea:** rows dropped by the county check.
- **personalFieldsRemoved:** records that had at least one field removed.
- **activeMs:** the sum of session durations, excluding stopped periods.

## 5. Redaction (NFR-4)

- **Headers and keys:** authorization, cookie, API key headers and password/token keys are removed.
- **Secret values:** a scrubber replaces the exact value of any secret env variable with `***` in every string.
- **URLs:** credential parameters are removed (`redactUrl`) before logging.
- **Personal fields:** they never appear in log messages. Only their field names and counts are logged.

## 6. Retention

- Runs are kept until deleted.
- `wellcrawl runs prune --older-than 90d` removes old runs and empty day folders.
- The `data-v1/` archive is never touched by the app.
