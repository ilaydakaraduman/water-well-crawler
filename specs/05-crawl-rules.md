# 05 — Crawl Rules

The core enforces these rules (`PoliteHttp`, `BrowserPool`, `HostGate`, `TermsGate`, `BudgetManager`), not the collectors. v0.2 keeps every v0.1 rule and adds terms decisions for discovered sites (§3), host decisions (§3.3), fair queueing across approaches (§4) and run budgets (§10).

## 1. Identification

- **User-Agent:** `WaterWellCrawler/<version> (research; respects robots.txt)`, with `+mailto:${CRAWLER_CONTACT_EMAIL}` added only if the user sets it. The browser uses the same User-Agent. It isn't disguised, and its fingerprint isn't spoofed.
- **CDN or firewall block:** a 403 "Request blocked" ends that host for the run as `BLOCKED_BY_SITE`. There's no retry and no change of User-Agent.

## 2. robots.txt

- **Fetching:** once per origin per run, cached for the run, and recorded in `page_visits`. Evaluated for the token `WaterWellCrawler`, falling back to `*`.
- **Status handling:**
  - `2xx`: apply the rules
  - `4xx`: everything is allowed
  - `5xx` or a network error after retries: everything is disallowed for that origin (`ROBOTS_DISALLOWED`, "robots.txt unavailable")
- **`Crawl-delay: N`:** the host's minimum interval becomes `max(default, N s)`. For example, `hub.arcgis.com` asks for 60 s, so it's used only sparingly (08 §1).
- **Sitemaps:** `Sitemap:` lines feed discovery step D5.
- **Checked before every request:**
  - API calls and file downloads
  - browser top-level navigations and form submissions
  - files downloaded through the browser
  
  Browser subresources follow §7.
- **Disallowed URLs:** a disallowed entry URL skips that source or work item. A disallowed URL found mid-crawl is skipped and counted, and the collector continues.
- **Robots refusals seen in v0.2 planning (2026-12-04):** `api.waterdata.usgs.gov` data paths, `query.wikidata.org/sparql`, and `www.wikidata.org/w/api.php`. None of them is requested.

## 3. Terms of use and host decisions

### 3.1 Nationwide services
Each service named in code has a desk-reviewed terms status in 08 §1 (`allowed`/`restricted`). `prohibited` services are never used.

### 3.2 Discovered sources (decided at run time, 09 D6)
A discovered source is used only when **all** of these hold:
1. robots.txt allows its entry URL.
2. Its publisher is a government, or the user gave it as a seed:
   - **Government website:** the registered domain ends in `.gov`, or matches a state or local `.us` pattern (`<st>.us`, `*.<st>.us`, `co.<county>.<st>.us`). Subdomains of an accepted domain count as that domain.
   - **ArcGIS item or service:** the item is public, and its organization is a government. That is decided by:
     - the service host ending in `.gov`, or
     - the org's website in its portal info ending in `.gov` or matching the `.us` patterns, or
     - the org name matching government words (`County`, `State of`, `Department`, `Division`, `Commission`, `Authority`, `City of`, `Town of`, `Geological Survey`, `Environmental`, `Natural Resources`, `Health`)
     
     The basis is stored in the evidence.
   - **Linked from a government page:** a non-government host linked from an accepted government page is allowed **only** for a platform type detected from its content: an ArcGIS REST service (`/rest/services/` path shape) or a document archive (Laserfiche WebLink markers). The decision is `linked_from_gov`, and the linking page is stored.
   - **Seed URL:** any domain, with the decision `seed`.
3. No terms page found for the site or item prohibits automated access:
   - **What's scanned:** a link matching `terms|disclaimer|policies|legal` on the site, or the ArcGIS item's `licenseInfo`.
   - **Prohibition:** wording such as `automated`, `robot`, `spider`, `scrap*` or `crawl*` within 120 characters of `prohibit*`, `not permitted`, `may not`, `must not` or `forbidden`.
   - **When found:** the source is skipped as `TERMS_PROHIBITED` with the snippet.
   - **When no terms page is found:** the source is allowed as `auto_gov_no_terms_found`.

Sources that fail rule 2 are skipped as `NOT_GOVERNMENT` and listed in the discovery panel with their URL, so the user can add them as seeds after reviewing them by hand.

**This is a heuristic.** It isn't legal advice and doesn't replace a human review. The summary lists every automatic decision with its evidence, so a reviewer can check it.

### 3.3 Host gate
A request may go only to:
- a nationwide service host (02 §6 rule 1),
- a host accepted by discovery for this run (`discovered_sources` with an accepted decision), or
- a subdomain of an accepted registered domain.

Anything else is refused (`host_refused` in `page_visits`). Redirects are checked against the same gate.

### 3.4 Never accepted automatically
Logins, account creation, "I agree" click-throughs that impose terms, and paid content. No credentials are used for discovered sites.

## 4. Rate limiting, politeness and fairness

- **Per-host limiter**, shared by all approaches in the run:
  - a minimum of **2,000 ms** between request starts, plus 0–500 ms jitter
  - at most **1** request in flight per host
  - `Crawl-delay` raises the interval
  - a `429` or `503` doubles it (cap 60 s) for the rest of the run
- **Fair queueing:**
  - each host's queue serves the approaches round-robin, so one approach can't take all of a shared host's slots
  - the global in-flight limit `RUN_MAX_INFLIGHT` (default 6) is split equally between the active approaches (09 §6)
- **Looser rates:** a service may declare one only if the publisher documents it.
- **Timeouts:**
  - connect: 15 s
  - total: 120 s for API calls, 300 s for files
  - browser navigation: 60 s
- **Per-file size cap:** `MAX_FILE_BYTES`, default 200 MiB.

## 5. Never request the same URL twice (per run)

- **Normalization:**
  - lowercase the scheme and host; drop the default port and the fragment
  - resolve `.`/`..` segments
  - sort query parameters
  - drop tracking parameters (`utm_*`, `fbclid`, `gclid`) and credential parameters
- **Key:** `method + normalizedUrl + sha256(body)`. The channel (HTTP, browser, browser download) is **not** part of the key.
- **Visited set:** run-wide across all approaches. It's held in memory and persisted through `page_visits`, so it survives stop/resume.
- **Already visited:** HTTP calls get the stored raw response (`fromRunCache=true`), and no new records are emitted from it (02 §6 rule 5).
  - A browser `goto` to a URL already fetched over HTTP is refused and logged as `cached`. The approaches are split so this doesn't come up in normal runs: discovery fetches only robots.txt, sitemaps, terms pages and catalog APIs, and HTML pages are left to the browser (09 §2 D5).
- **Retries and redirects:** retries are attempts on one visit. A redirect's final URL is marked visited too.

## 6. Credentials

- The `.env` file is git-ignored. v0.2 has **no** site-specific credentials:
  - `NC_ACCELA_*` is removed
  - `USGS_API_KEY` stays optional for the USGS API, if robots.txt ever allows it
- Credential parameters are added when a request is sent and removed from every stored URL, log and export. Secrets are scrubbed by value from logs (06 §5).
- The browser never logs in. A login wall ends that site as `LOGIN_REQUIRED`.

## 7. Browser usage (Playwright)

- **Setup:**
  - headless Chromium, one browser per run, launched only if the browser approach has work
  - one isolated context per site, discarded at the end of each work item
  - no `storageState` is written to disk
- **Blocked resources:** images, media, fonts and known analytics. The exception is image documents being downloaded on purpose.
- **Subresources:** XHR and fetch requests the page makes itself may go to the same registered domain, or to an ArcGIS service host the page uses, without a separate robots check. Any other host is aborted. Captured JSON is saved as raw.
- **Forms:** only public search forms with **one** text field and no password or CAPTCHA field are filled, with the county name and water terms (09 B1, B2). Each submission goes through the visited, robots and rate gates, keyed by the form's action URL plus the body hash.
- **Downloads:** the browser's download event is captured into the document sink. The final file URL is checked against robots.txt and the host gate before the click is allowed. It counts against the browser approach's download budget.
- **Waits:** explicit selectors or response waits, capped at 15 s per page. No fixed sleeps besides the politeness delay.
- **Prefer APIs:** when a page reveals a clean API (ArcGIS REST), the service is handed to the API approach rather than scraped (02 §6 rule 8).

## 8. CAPTCHA, bot walls, logins

- **Checked:** after every browser navigation and on HTML responses.
- **Signs:**
  - reCAPTCHA, hCaptcha, Cloudflare Turnstile or challenge scripts
  - the `cf-mitigated` header
  - a 403 challenge page
  - the text "verify you are human" or "access denied"
  - a password field on the landing page
- **Action:** stop that site or work item (`CAPTCHA` or `LOGIN_REQUIRED`) and record the URL as a manual-access link. **No solving, no stealth plugins, no proxy rotation.**

## 9. Retries and failure policy

| Condition | Action |
|---|---|
| Network error, timeout, `408`, `429`, `500`, `502`, `503`, `504` | Up to 3 retries. Backoff 2 s → 4 s → 8 s, ±25 % jitter, `Retry-After` honoured (cap 120 s) |
| Other `4xx` | No retry. `404` → warning, continue. `401`/`403` → CAPTCHA check, then `LOGIN_REQUIRED` or `BLOCKED_BY_SITE` |
| Parse failure | Record or file rejected, continue |
| Circuit breaker | 5 consecutive failures to one host → that host is closed for the run, and its work items end as `CIRCUIT_OPEN` |

## 10. Budgets and limits

- **Run budget, split equally between the selected approaches** (09 §6): `RUN_MAX_DURATION_MS` (90 min), `RUN_MAX_RECORDS` (600,000), `RUN_MAX_DOWNLOADS` (900), `RUN_MAX_BYTES` (6 GiB).
- **Discovery** has its own cap: `DISCOVERY_MAX_MS` (5 min) and `DISCOVERY_MAX_REQUESTS` (300). That time comes out of the run duration before the split.
- **Reaching a share:** an approach waits (`waiting_budget`) and continues when another approach finishes and leaves budget unused. At the run deadline, work stops and unfinished items stay `pending`, so a resume can continue them.
- **Per-site caps** stop one site from using all of an approach's share:
  - `BROWSER_MAX_PAGES_PER_SITE` (60)
  - `BROWSER_MAX_DEPTH` (3)
  - `ARCHIVE_MAX_FOLDERS` (200)
  - `ARCHIVE_MAX_DOWNLOADS_PER_ARCHIVE`, default one third of the browser download share
- **Budget refusals:** a request refused by the budget is logged once per collector (`budget_refused`). It never fails the run.

## 11. Data hygiene

- Only public data is collected.
- Raw files and documents stay under `DATA_DIR` and are never uploaded.
- Personal information is handled as in 03 §4. The .gov registry's security contact email column is never stored in the database.
