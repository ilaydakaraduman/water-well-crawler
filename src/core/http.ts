import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { robotsParser } from './robots.ts';
import { config } from '../config.ts';
import type { Store } from '../store/db.ts';
import { normalizeUrl, redactUrl } from './url.ts';
import {
  BlockedError, CancelledError, CaptchaError, CircuitOpenError, CrawlError, HttpError, LimitError,
  RobotsDisallowedError,
  type FetchMeta, type ScopedLogger, type SourceDefinition, type SourceLimits,
} from './types.ts';

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 4;
const CIRCUIT_THRESHOLD = 5;
const BLOCK_PAGE = /request blocked|the request could not be satisfied/i;
// Passive Cloudflare beacons (/cdn-cgi/challenge-platform) appear on normal pages, so they don't count here.
const CAPTCHA_PAGE = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|verify you are human|are you a robot|<title>\s*just a moment/i;

export const DEFAULT_LIMITS: SourceLimits = { maxRequests: 5000, maxBytes: 2 * 1024 ** 3, maxDurationMs: 60 * 60_000 };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Serializes requests to one host and spaces them out. Shared by every source in the run. */
class HostGate {
  tail: Promise<unknown> = Promise.resolve();
  nextAt = 0;
  intervalMs: number;
  consecutiveFailures = 0;
  constructor(intervalMs: number) {
    this.intervalMs = intervalMs;
  }
  run<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const result = this.tail.then(async () => {
      const wait = this.nextAt - Date.now();
      if (wait > 0) await sleep(wait, signal);
      try {
        return await fn();
      } finally {
        this.nextAt = Date.now() + this.intervalMs + Math.random() * config.jitterMs;
      }
    });
    this.tail = result.catch(() => undefined);
    return result;
  }
}

interface RobotsPolicy {
  allowed(url: string): boolean;
  crawlDelayMs: number;
  blockAll?: string;
}

interface StoredResponse {
  meta: FetchMeta;
  absolutePath: string;
}

export interface SourceCounters {
  requests: number;
  pagesVisited: number;
  cacheHits: number;
  retries: number;
  robotsBlocked: number;
  bytes: number;
}

/** State shared across all sources in a run: robots cache, host gates, visited set. */
export class RunInfra {
  runId: string;
  runDir: string;
  store: Store;
  signal: AbortSignal;
  log: ScopedLogger;
  robots = new Map<string, Promise<RobotsPolicy>>();
  gates = new Map<string, HostGate>();
  visited = new Map<string, Promise<StoredResponse>>();

  constructor(runId: string, runDir: string, store: Store, signal: AbortSignal, log: ScopedLogger) {
    this.runId = runId;
    this.runDir = runDir;
    this.store = store;
    this.signal = signal;
    this.log = log;
  }

  gate(host: string, intervalMs: number): HostGate {
    let gate = this.gates.get(host);
    if (!gate) {
      gate = new HostGate(intervalMs);
      this.gates.set(host, gate);
    }
    return gate;
  }

  robotsFor(origin: string, sourceId: string): Promise<RobotsPolicy> {
    let policy = this.robots.get(origin);
    if (!policy) {
      policy = this.fetchRobots(origin, sourceId);
      this.robots.set(origin, policy);
    }
    return policy;
  }

  private async fetchRobots(origin: string, sourceId: string): Promise<RobotsPolicy> {
    const url = `${origin}/robots.txt`;
    const started = new Date().toISOString();
    let lastError = 'unknown';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, {
          headers: { 'user-agent': config.userAgent },
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
        });
        const text = await res.text();
        this.store.recordVisit({
          run_id: this.runId, source_id: sourceId, url_normalized: url, method: 'GET', body_hash: '', via: 'http',
          status: res.status, bytes: text.length, started_at: started, duration_ms: 0, attempts: attempt,
          outcome: 'robots', raw_ref: null,
        });
        this.log.info('robots.fetch', `${url} -> ${res.status}`, { sourceId });
        if (res.status >= 200 && res.status < 300) {
          const parser = robotsParser(url, text);
          const delay = parser.getCrawlDelay(config.robotsToken) ?? 0;
          return {
            allowed: (u) => parser.isAllowed(u, config.robotsToken) !== false,
            crawlDelayMs: delay * 1000,
          };
        }
        if (res.status >= 400 && res.status < 500) return { allowed: () => true, crawlDelayMs: 0 };
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        if (this.signal.aborted) throw new CancelledError();
        lastError = (err as Error).message;
      }
      await sleep(2000 * attempt, this.signal);
    }
    return { allowed: () => false, crawlDelayMs: 0, blockAll: `robots.txt unavailable (${lastError})` };
  }
}

export interface ReqOpts {
  timeoutMs?: number;
}

/** The only network path for sources. Applies every rule in 05-crawl-rules.md. */
export class PoliteHttp {
  infra: RunInfra;
  def: SourceDefinition;
  log: ScopedLogger;
  counters: SourceCounters = { requests: 0, pagesVisited: 0, cacheHits: 0, retries: 0, robotsBlocked: 0, bytes: 0 };
  limits: SourceLimits;
  startedAt = Date.now();
  onActivity: () => void = () => {};

  constructor(infra: RunInfra, def: SourceDefinition, log: ScopedLogger) {
    this.infra = infra;
    this.def = def;
    this.log = log;
    this.limits = { ...DEFAULT_LIMITS, ...def.limits };
  }

  /** Throws RobotsDisallowedError when the URL may not be fetched. */
  async checkRobots(url: string): Promise<void> {
    const parsed = new URL(url);
    const policy = await this.infra.robotsFor(parsed.origin, this.def.id);
    if (!policy.allowed(url)) {
      this.counters.robotsBlocked++;
      this.log.warn('robots.block', `Blocked by robots.txt: ${redactUrl(url)}`);
      throw new RobotsDisallowedError(redactUrl(url), policy.blockAll);
    }
    const gate = this.infra.gate(parsed.host, this.def.rateLimit?.minIntervalMs ?? config.defaultIntervalMs);
    if (policy.crawlDelayMs > gate.intervalMs) gate.intervalMs = policy.crawlDelayMs;
  }

  async getText(url: string, opts: ReqOpts = {}): Promise<{ text: string; meta: FetchMeta }> {
    const { body, meta } = await this.request(url, opts);
    return { text: body.toString('utf8'), meta };
  }

  async getJson<T>(url: string, opts: ReqOpts = {}): Promise<{ data: T; meta: FetchMeta }> {
    const { text, meta } = await this.getText(url, opts);
    return { data: JSON.parse(text) as T, meta };
  }

  async request(url: string, opts: ReqOpts = {}, hops = 0): Promise<{ body: Buffer; meta: FetchMeta }> {
    if (this.infra.signal.aborted) throw new CancelledError();
    if (hops > 5) throw new CrawlError('HTTP_ERROR', `Too many redirects at ${redactUrl(url)}`);
    const parsed = new URL(url);
    if (!this.def.hosts.includes(parsed.host)) {
      throw new CrawlError('UNEXPECTED', `${parsed.host} is not on the host list of ${this.def.id}`);
    }
    const normalized = normalizeUrl(url);
    const key = `GET ${normalized}`;

    const seen = this.infra.visited.get(key);
    if (seen) {
      const stored = await seen;
      this.counters.cacheHits++;
      this.log.debug('http.cache_hit', normalized);
      return { body: fs.readFileSync(stored.absolutePath), meta: { ...stored.meta, fromRunCache: true } };
    }

    await this.checkRobots(url);
    this.enforceLimits();

    const pending = this.fetchWithRetries(url, normalized, parsed.host, opts, hops);
    this.infra.visited.set(key, pending);
    const stored = await pending;
    return { body: fs.readFileSync(stored.absolutePath), meta: stored.meta };
  }

  private enforceLimits(): void {
    if (this.counters.requests >= this.limits.maxRequests) throw new LimitError(`maxRequests ${this.limits.maxRequests} reached`);
    if (this.counters.bytes >= this.limits.maxBytes) throw new LimitError(`maxBytes ${this.limits.maxBytes} reached`);
    if (Date.now() - this.startedAt >= this.limits.maxDurationMs) throw new LimitError('maxDurationMs reached');
  }

  private async fetchWithRetries(url: string, normalized: string, host: string, opts: ReqOpts, hops: number): Promise<StoredResponse> {
    const gate = this.infra.gate(host, this.def.rateLimit?.minIntervalMs ?? config.defaultIntervalMs);
    if (gate.consecutiveFailures >= CIRCUIT_THRESHOLD) throw new CircuitOpenError(host);

    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    let attempts = 0;
    const visit = (status: number, bytes: number, outcome: string, rawRef: string | null) =>
      this.infra.store.recordVisit({
        run_id: this.infra.runId, source_id: this.def.id, url_normalized: normalized, method: 'GET', body_hash: '',
        via: 'http', status, bytes, started_at: startedAt, duration_ms: Date.now() - t0, attempts, outcome, raw_ref: rawRef,
      });

    let lastError: Error = new Error('no attempt made');
    let lastStatus = 0;
    while (attempts < MAX_ATTEMPTS) {
      attempts++;
      if (this.infra.signal.aborted) throw new CancelledError();
      let waitMs = 2000 * 2 ** (attempts - 1) * (0.75 + Math.random() * 0.5);
      try {
        const res = await gate.run(async () => {
          this.counters.requests++;
          this.log.debug('http.request', redactUrl(url), { attempt: attempts });
          const r = await fetch(url, {
            redirect: 'manual',
            headers: { 'user-agent': config.userAgent, accept: '*/*' },
            signal: AbortSignal.any([this.infra.signal, AbortSignal.timeout(opts.timeoutMs ?? 120_000)]),
          });
          return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
        }, this.infra.signal);
        lastStatus = res.status;
        this.counters.bytes += res.body.length;
        this.onActivity();

        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          visit(res.status, res.body.length, 'redirect', null);
          const target = new URL(res.headers.get('location')!, url).toString();
          const final = await this.request(target, opts, hops + 1);
          return { meta: final.meta, absolutePath: path.join(this.infra.runDir, final.meta.rawRef) };
        }
        if (res.status >= 200 && res.status < 300) {
          gate.consecutiveFailures = 0;
          const contentType = res.headers.get('content-type') ?? undefined;
          if (contentType?.includes('html') && CAPTCHA_PAGE.test(res.body.toString('utf8', 0, 20_000))) {
            visit(res.status, res.body.length, 'captcha', null);
            throw new CaptchaError(redactUrl(url));
          }
          const stored = this.saveRaw(res.body, contentType, normalized, res.status, startedAt);
          visit(res.status, res.body.length, 'ok', stored.meta.rawRef);
          this.counters.pagesVisited++;
          this.onActivity();
          return stored;
        }
        if (res.status === 403) {
          const text = res.body.toString('utf8', 0, 20_000);
          const captcha = CAPTCHA_PAGE.test(text) || res.headers.get('cf-mitigated') !== null;
          visit(res.status, res.body.length, captcha ? 'captcha' : 'blocked', null);
          if (captcha) throw new CaptchaError(redactUrl(url));
          if (BLOCK_PAGE.test(text)) throw new BlockedError(redactUrl(url));
          throw new HttpError(403, redactUrl(url));
        }
        if (!RETRYABLE.has(res.status)) {
          visit(res.status, res.body.length, 'error', null);
          throw new HttpError(res.status, redactUrl(url));
        }
        if (res.status === 429 || res.status === 503) gate.intervalMs = Math.min(gate.intervalMs * 2, 60_000);
        const retryAfter = Number(res.headers.get('retry-after'));
        if (retryAfter > 0) waitMs = Math.min(retryAfter * 1000, 120_000);
        lastError = new HttpError(res.status, redactUrl(url));
      } catch (err) {
        if (err instanceof CrawlError) throw err;
        if (this.infra.signal.aborted) throw new CancelledError();
        lastError = err as Error;
      }
      if (attempts < MAX_ATTEMPTS) {
        this.counters.retries++;
        this.log.warn('http.retry', `Retry ${attempts} for ${redactUrl(url)}: ${lastError.message}`);
        await sleep(waitMs, this.infra.signal);
      }
    }
    gate.consecutiveFailures++;
    visit(lastStatus, 0, 'error', null);
    if (lastError instanceof HttpError) throw lastError;
    throw new CrawlError('HTTP_ERROR', `${lastError.message} for ${redactUrl(url)}`);
  }

  private saveRaw(body: Buffer, contentType: string | undefined, url: string, status: number, requestedAt: string): StoredResponse {
    const sha256 = createHash('sha256').update(body).digest('hex');
    const ext = contentType?.includes('json') ? 'json' : contentType?.includes('html') ? 'html'
      : contentType?.includes('xml') ? 'xml' : contentType?.includes('csv') ? 'csv' : 'txt';
    const rawRef = path.join('raw', this.def.id, `${sha256}.${ext}`);
    const absolutePath = path.join(this.infra.runDir, rawRef);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, body);
    return { absolutePath, meta: { url, requestedAt, status, contentType, rawRef, sha256, fromRunCache: false } };
  }
}
