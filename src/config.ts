import { config as loadEnv } from 'dotenv';
import path from 'node:path';

const parsed = loadEnv({ quiet: true }).parsed ?? {};

const SECRET_NAME = /(_KEY|_TOKEN|_PASSWORD|_SECRET|_USERNAME)$/;
const secretValues = Object.entries(parsed)
  .filter(([k, v]) => SECRET_NAME.test(k) && v)
  .map(([, v]) => v);

const contact = process.env.CRAWLER_CONTACT_EMAIL?.trim();
const int = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const config = {
  version: '0.2.0',
  dataDir: path.resolve(process.env.DATA_DIR || './data'),
  port: int('PORT', 3000),
  timezone: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
  exportPersonalInfo: process.env.EXPORT_PERSONAL_INFO === 'true',
  logLevel: process.env.LOG_LEVEL || 'info',
  userAgent: `WaterWellCrawler/0.2 (${contact ? `+mailto:${contact}; ` : ''}research; respects robots.txt)`,
  robotsToken: 'WaterWellCrawler',
  defaultIntervalMs: 2000,
  jitterMs: 500,
  maxFileBytes: int('MAX_FILE_BYTES', 200 * 1024 ** 2),
  budget: {
    durationMs: int('RUN_MAX_DURATION_MS', 90 * 60_000),
    records: int('RUN_MAX_RECORDS', 600_000),
    downloads: int('RUN_MAX_DOWNLOADS', 900),
    bytes: int('RUN_MAX_BYTES', 6 * 1024 ** 3),
    inflight: int('RUN_MAX_INFLIGHT', 6),
  },
  discovery: {
    maxMs: int('DISCOVERY_MAX_MS', 5 * 60_000),
    maxRequests: int('DISCOVERY_MAX_REQUESTS', 300),
    maxSites: int('DISCOVERY_MAX_SITES', 8),
    maxStateSites: int('DISCOVERY_MAX_STATE_SITES', 5),
    maxServices: int('DISCOVERY_MAX_SERVICES', 25),
    maxFiles: int('DISCOVERY_MAX_FILES', 20),
    searchPages: int('DISCOVERY_SEARCH_PAGES', 5),
    useHub: process.env.DISCOVERY_USE_HUB === 'true',
  },
  browser: {
    maxPagesPerSite: int('BROWSER_MAX_PAGES_PER_SITE', 60),
    maxDepth: int('BROWSER_MAX_DEPTH', 3),
    maxSiteMs: int('BROWSER_MAX_SITE_MS', 8 * 60_000),
    archiveMaxFolders: int('ARCHIVE_MAX_FOLDERS', 200),
  },
  secretValues,
};

export type Config = typeof config;
