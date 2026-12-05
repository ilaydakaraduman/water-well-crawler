export type Approach = 'api' | 'browser' | 'download';
export const APPROACHES: Approach[] = ['api', 'browser', 'download'];
/** Discovery shares the HTTP machinery but is not an approach and has its own cap (09 §2). */
export type Lane = Approach | 'discovery';

export type DataKind = 'wells' | 'water_levels' | 'water_quality' | 'driller_reports' | 'documents';
export const DATA_KINDS: DataKind[] = ['wells', 'water_levels', 'water_quality', 'driller_reports', 'documents'];

export type CountyAssignment =
  | 'api_county_filter'
  | 'record_county_field'
  | 'point_in_polygon'
  | 'publisher_jurisdiction'
  | 'archive_metadata'
  | 'search_context'
  | 'seed_assumed';
export const COUNTY_ASSIGNMENTS: CountyAssignment[] = [
  'api_county_filter', 'record_county_field', 'point_in_polygon', 'publisher_jurisdiction', 'archive_metadata', 'search_context', 'seed_assumed',
];

export const CONFIDENCE: Record<CountyAssignment, 'high' | 'medium' | 'low'> = {
  api_county_filter: 'high',
  record_county_field: 'high',
  point_in_polygon: 'high',
  publisher_jurisdiction: 'medium',
  archive_metadata: 'medium',
  search_context: 'low',
  seed_assumed: 'low',
};

export type SkipReason =
  | 'TERMS_PROHIBITED' | 'NOT_GOVERNMENT' | 'ROBOTS_DISALLOWED' | 'CAPTCHA' | 'LOGIN_REQUIRED' | 'BLOCKED_BY_SITE'
  | 'HOST_REFUSED' | 'NOT_RELEVANT' | 'NO_PUBLIC_ACCESS' | 'HTTP_ERROR' | 'CIRCUIT_OPEN' | 'PARSE_ERROR'
  | 'LIMIT_REACHED' | 'STOPPED' | 'UNEXPECTED';

export interface CountyRef {
  stateFips: string;
  stateCode: string;
  stateName: string;
  countyFips: string;
  geoid: string;
  name: string;
  fullName: string;
  lat: number;
  lon: number;
  boundary?: Geometry;
  bbox?: [number, number, number, number];
}

export type Geometry =
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] };

export interface FetchMeta {
  url: string;
  requestedAt: string;
  status: number;
  contentType?: string;
  rawRef: string;
  sha256: string;
  fromRunCache: boolean;
  /** Collector and source that first fetched the URL in this run. */
  owner: string;
  via: 'http' | 'browser' | 'browser_xhr' | 'browser_download';
}

export interface ScopedLogger {
  debug(event: string, msg: string, extra?: object): void;
  info(event: string, msg: string, extra?: object): void;
  warn(event: string, msg: string, extra?: object): void;
  error(event: string, msg: string, extra?: object): void;
}

export interface RecordProvenance {
  meta: FetchMeta;
  /** Where in the raw file: "row:17", "feature:203", "table:2/row:9". Assigned in order if omitted. */
  rawLocator?: string;
  /** Canonical field → original field path. */
  fieldSources: Record<string, string>;
  county: { method: CountyAssignment; detail: string };
}

export interface DiscoveredSource {
  id: string;
  kind: 'arcgis_service' | 'arcgis_file' | 'agency_site' | 'document_archive' | 'seed_page' | 'seed_file' | 'site_file';
  url: string;
  host: string;
  title?: string;
  publisher?: string;
  discoveredBy: 'tigerweb' | 'arcgis_catalog' | 'arcgis_webmap' | 'arcgis_item_link' | 'dotgov_registry' | 'seed' | 'sitemap' | 'link';
  evidence: Record<string, unknown>;
  approach: Approach;
  termsDecision: string;
  termsEvidence?: string;
  score: number;
}

export class CrawlError extends Error {
  reasonCode: SkipReason;
  manualUrl?: string;
  constructor(reasonCode: SkipReason, message: string) {
    super(message);
    this.reasonCode = reasonCode;
  }
}
export class HttpError extends CrawlError {
  status: number;
  constructor(status: number, url: string) {
    super('HTTP_ERROR', `HTTP ${status} for ${url}`);
    this.status = status;
  }
}
export class RobotsDisallowedError extends CrawlError {
  constructor(url: string, detail?: string) {
    const robotsUrl = `${new URL(url).origin}/robots.txt`;
    super('ROBOTS_DISALLOWED', detail ? `${robotsUrl}: ${detail}. Requested URL: ${url}` : `${robotsUrl} disallows this URL, so it was not requested: ${url}`);
  }
}
export class HostRefusedError extends CrawlError {
  constructor(host: string) {
    super('HOST_REFUSED', `${host} is neither a nationwide service nor accepted by discovery for this run`);
  }
}
export class BlockedError extends CrawlError {
  constructor(url: string) {
    super('BLOCKED_BY_SITE', `Site or CDN refused the request (403) for ${url}`);
  }
}
export class CaptchaError extends CrawlError {
  constructor(url: string) {
    super('CAPTCHA', `CAPTCHA or bot challenge at ${url}`);
  }
}
export class LoginRequiredError extends CrawlError {
  constructor(url: string) {
    super('LOGIN_REQUIRED', `Login required at ${url}`);
  }
}
export class StoppedError extends CrawlError {
  constructor() {
    super('STOPPED', 'Run stopped');
  }
}
export class CircuitOpenError extends CrawlError {
  constructor(host: string) {
    super('CIRCUIT_OPEN', `Too many consecutive failures on ${host}`);
  }
}
/** Internal: the approach used up its share. The scheduler makes it wait (09 §6). */
export class BudgetExhausted extends Error {
  kind: 'records' | 'downloads' | 'bytes';
  constructor(kind: 'records' | 'downloads' | 'bytes') {
    super(`Approach budget for ${kind} used up`);
    this.kind = kind;
  }
}
