import type { PoliteHttp } from './http.ts';
import type { RecordSink } from '../store/sink.ts';

export type DataType = 'inventory' | 'construction' | 'driller_report' | 'water_level' | 'water_quality';
export type AccessMethod = 'api' | 'http-html' | 'browser' | 'bulk-download';
export type TermsStatus = 'allowed' | 'restricted' | 'prohibited' | 'unreviewed';
export type SkipReason =
  | 'TERMS_PROHIBITED' | 'TERMS_UNREVIEWED' | 'ROBOTS_DISALLOWED' | 'MISSING_CREDENTIALS' | 'CAPTCHA'
  | 'AUTH_FAILED' | 'NOT_APPLICABLE' | 'NO_PUBLIC_ACCESS' | 'DEFERRED' | 'BLOCKED_BY_SITE' | 'HTTP_ERROR'
  | 'CIRCUIT_OPEN' | 'PARSE_ERROR' | 'LIMIT_REACHED' | 'CANCELLED' | 'UNEXPECTED';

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
}

export interface SourceLimits {
  maxRequests: number;
  maxBytes: number;
  maxDurationMs: number;
}

export interface SourceDefinition {
  id: string;
  name: string;
  publisher: string;
  jurisdiction: 'national' | 'state' | 'county';
  homepageUrl: string;
  dataTypes: DataType[];
  access: AccessMethod;
  hosts: string[];
  rateLimit?: { minIntervalMs: number };
  terms: { status: TermsStatus; url?: string; reviewedOn?: string; notes: string };
  limits?: Partial<SourceLimits>;
  unavailable?: { reasonCode: SkipReason; detail: string; manualUrl?: string };
  /** Checked against robots.txt before the source starts. */
  entryUrl?(county: CountyRef): string;
  crawl?(ctx: SourceContext): Promise<SourceResultMeta | void>;
}

export interface StateAdapter {
  stateCode: string;
  version: string;
  description: string;
  listSources(county: CountyRef): SourceDefinition[];
}

export interface SourceResultMeta {
  notes?: string[];
}

export interface FetchMeta {
  url: string;
  requestedAt: string;
  status: number;
  contentType?: string;
  rawRef: string;
  sha256: string;
  fromRunCache: boolean;
}

export interface ScopedLogger {
  debug(event: string, msg: string, extra?: object): void;
  info(event: string, msg: string, extra?: object): void;
  warn(event: string, msg: string, extra?: object): void;
  error(event: string, msg: string, extra?: object): void;
}

export interface ProgressReporter {
  phase(label: string): void;
  total(n: number | null): void;
  tick(n?: number): void;
}

export interface SourceContext {
  run: { id: string; startedAt: string };
  county: CountyRef;
  source: { id: string; name: string };
  signal: AbortSignal;
  http: PoliteHttp;
  records: RecordSink;
  progress: ProgressReporter;
  log: ScopedLogger;
  exportPersonalInfo: boolean;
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
export class LimitError extends CrawlError {
  constructor(message: string) {
    super('LIMIT_REACHED', message);
  }
}
export class CancelledError extends CrawlError {
  constructor() {
    super('CANCELLED', 'Run cancelled');
  }
}
export class CircuitOpenError extends CrawlError {
  constructor(host: string) {
    super('CIRCUIT_OPEN', `Too many consecutive failures on ${host}`);
  }
}
