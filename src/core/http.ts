import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { Row, Store } from '../store/db.ts';
import type { BudgetManager } from './budget.ts';
import type { HostPolicy } from './hosts.ts';
import { robotsParser } from './robots.ts';
import { normalizeUrl, redactUrl } from './url.ts';
import {
  BlockedError, BudgetExhausted, CaptchaError, CircuitOpenError, CrawlError, HostRefusedError, HttpError, RobotsDisallowedError,
  StoppedError, type Approach, type FetchMeta, type Lane, type ScopedLogger,
} from './types.ts';

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 4;
const CIRCUIT_THRESHOLD = 5;
const BLOCK_PAGE = /request blocked|the request could not be satisfied/i;
// Passive Cloudflare beacons (/cdn-cgi/challenge-platform) appear on normal pages, so they don't count here.
export const CAPTCHA_PAGE = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|verify you are human|are you a robot|<title>\s*just a moment/i;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new StoppedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new StoppedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Filesystem-safe source key: other characters become "_", long keys get a hash suffix (03 §2). */
export function sourceKey(sourceId: string): string {
  const safe = sourceId.replace(/[^A-Za-z0-9._-]/g, '_');
  return safe.length <= 80 ? safe : `${safe.slice(0, 80)}-${createHash('sha256').update(sourceId).digest('hex').slice(0, 8)}`;
}

export function extensionFor(contentType: string | undefined, url: string): string {
  const fromUrl = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase();
  const ct = contentType ?? '';
  if (/json/.test(ct)) return /geo\+json/.test(ct) ? 'geojson' : 'json';
  if (/html/.test(ct)) return 'html';
  if (/zip/.test(ct)) return 'zip';
  if (/pdf/.test(ct)) return 'pdf';
  if (/csv/.test(ct)) return 'csv';
  if (/spreadsheetml/.test(ct)) return 'xlsx';
  if (/ms-excel/.test(ct)) return 'xls';
  if (/xml/.test(ct)) return 'xml';
  if (/tiff/.test(ct)) return 'tif';
  if (/jpeg/.test(ct)) return 'jpg';
  if (/png/.test(ct)) return 'png';
  return fromUrl ?? 'bin';
}

interface Task {
  lane: Lane;
  run: () => void;
  reject: (err: Error) => void;
  signal: AbortSignal;
}

/**
 * One host: one request in flight, spaced by the interval, and served round-robin across lanes so that one
 * approach cannot take a shared host's whole capacity (05 §4).
 */
export class HostQueue {
  intervalMs: number;
  nextAt = 0;
  busy = false;
  consecutiveFailures = 0;
  private queues = new Map<Lane, Task[]>();
  private lastLane: Lane | null = null;

  constructor(intervalMs: number) {
    this.intervalMs = intervalMs;
  }

  run<T>(lane: Lane, fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task: Task = {
        lane, signal, reject,
        run: () => {
          fn().then(resolve, reject).finally(() => {
            this.nextAt = Date.now() + this.intervalMs + Math.random() * config.jitterMs;
            this.busy = false;
            this.pump();
          });
        },
      };
      const q = this.queues.get(lane) ?? [];
      q.push(task);
      this.queues.set(lane, q);
      this.pump();
    });
  }

  private pickLane(): Lane | null {
    const lanes = [...this.queues.keys()];
    const start = this.lastLane ? lanes.indexOf(this.lastLane) + 1 : 0;
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[(start + i) % lanes.length];
      if (this.queues.get(lane)!.length) return lane;
    }
    return null;
  }

  private pump(): void {
    if (this.busy) return;
    const lane = this.pickLane();
    if (!lane) return;
    const task = this.queues.get(lane)!.shift()!;
    if (task.signal.aborted) {
      task.reject(new StoppedError());
      return this.pump();
    }
    this.busy = true;
    this.lastLane = lane;
    const wait = Math.max(0, this.nextAt - Date.now());
    setTimeout(() => {
      if (task.signal.aborted) {
        this.busy = false;
        task.reject(new StoppedError());
        return this.pump();
      }
      task.run();
    }, wait);
  }
}

interface RobotsPolicy {
  allowed(url: string): boolean;
  crawlDelayMs: number;
  sitemaps: string[];
  blockAll?: string;
}

interface StoredResponse {
  meta: FetchMeta;
  absolutePath: string;
}

export interface InfraOptions {
  runId: string;
  runDir: string;
  store: Store;
  signal: AbortSignal;
  log: ScopedLogger;
  hosts: HostPolicy;
  budget: BudgetManager;
}

/** State shared by every lane of a run: robots cache, host queues, visited set, host gate, budget. */
export class RunInfra {
  runId: string;
  runDir: string;
  store: Store;
  signal: AbortSignal;
  log: ScopedLogger;
  hosts: HostPolicy;
  budget: BudgetManager;
  robots = new Map<string, Promise<RobotsPolicy>>();
  queues = new Map<string, HostQueue>();
  visited = new Map<string, Promise<StoredResponse>>();
  /** URLs fetched in an earlier session whose response wasn't stored (errors, redirects): not requested again. */
  failedBefore = new Map<string, Row>();

  constructor(o: InfraOptions) {
    this.runId = o.runId;
    this.runDir = o.runDir;
    this.store = o.store;
    this.signal = o.signal;
    this.log = o.log;
    this.hosts = o.hosts;
    this.budget = o.budget;
  }

  /** Rebuilds the visited set from page_visits, so a resumed run never requests a URL twice (05 §5). */
  restoreVisited(): number {
    let n = 0;
    for (const v of this.store.visits(this.runId)) {
      const key = `${v.method} ${v.url_normalized} ${v.body_hash}`;
      if (v.outcome === 'robots') continue;
      if (v.raw_ref && fs.existsSync(path.join(this.runDir, v.raw_ref))) {
        const meta: FetchMeta = {
          url: v.url_normalized, requestedAt: v.started_at, status: v.status, rawRef: v.raw_ref,
          sha256: path.basename(v.raw_ref).split('.')[0], fromRunCache: false, owner: `${v.collector_id}|${v.source_id}`, via: v.via,
        };
        this.visited.set(key, Promise.resolve({ meta, absolutePath: path.join(this.runDir, v.raw_ref) }));
      } else {
        this.failedBefore.set(key, v);
      }
      n++;
    }
    return n;
  }

  queue(host: string): HostQueue {
    let q = this.queues.get(host);
    if (!q) {
      q = new HostQueue(config.defaultIntervalMs);
      this.queues.set(host, q);
    }
    return q;
  }

  robotsFor(origin: string, lane: Lane, collectorId: string, sourceId: string): Promise<RobotsPolicy> {
    let policy = this.robots.get(origin);
    if (!policy) {
      policy = this.fetchRobots(origin, lane, collectorId, sourceId);
      this.robots.set(origin, policy);
    }
    return policy;
  }

  private async fetchRobots(origin: string, lane: Lane, collectorId: string, sourceId: string): Promise<RobotsPolicy> {
    const url = `${origin}/robots.txt`;
    let lastError = 'unknown';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const started = new Date().toISOString();
      try {
        const res = await fetch(url, {
          headers: { 'user-agent': config.userAgent },
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]),
        });
        const text = await res.text();
        this.store.recordVisit({
          run_id: this.runId, approach: lane, collector_id: collectorId, source_id: sourceId, url_normalized: url, method: 'GET',
          body_hash: '', via: 'http', status: res.status, bytes: text.length, started_at: started, duration_ms: 0, attempts: attempt,
          outcome: 'robots', raw_ref: null,
        });
        this.log.info('robots.fetch', `${url} -> ${res.status}`);
        if (res.status >= 200 && res.status < 300) {
          const parser = robotsParser(url, text);
          return {
            allowed: (u) => parser.isAllowed(u, config.robotsToken) !== false,
            crawlDelayMs: (parser.getCrawlDelay(config.robotsToken) ?? 0) * 1000,
            sitemaps: parser.getSitemaps(),
          };
        }
        if (res.status >= 400 && res.status < 500) return { allowed: () => true, crawlDelayMs: 0, sitemaps: [] };
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        if (this.signal.aborted) throw new StoppedError();
        lastError = ((err as Error & { cause?: { code?: string } }).cause?.code) ?? (err as Error).message;
      }
      await sleep(2000 * attempt, this.signal);
    }
    this.log.warn('robots.fetch', `${url} unavailable (${lastError}); treating the whole host as disallowed`);
    return { allowed: () => false, crawlDelayMs: 0, sitemaps: [], blockAll: `robots.txt unavailable (${lastError})` };
  }

  /** Stores a body as a raw file under raw/<lane>/<sourceKey>/ and returns its metadata. */
  saveRaw(body: Buffer, contentType: string | undefined, url: string, scope: { lane: Lane; sourceId: string; owner: string }, via: FetchMeta['via'], status = 200, requestedAt = new Date().toISOString()): StoredResponse {
    const sha256 = createHash('sha256').update(body).digest('hex');
    const rawRef = path.join('raw', scope.lane, sourceKey(scope.sourceId), `${sha256}.${extensionFor(contentType, url)}`).replace(/\\/g, '/');
    const absolutePath = path.join(this.runDir, rawRef);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    if (!fs.existsSync(absolutePath)) fs.writeFileSync(absolutePath, body);
    return { absolutePath, meta: { url, requestedAt, status, contentType, rawRef, sha256, fromRunCache: false, owner: scope.owner, via } };
  }
}

export interface HttpCounters {
  requests: number;
  pages_visited: number;
  cache_hits: number;
  retries: number;
  robots_blocked: number;
  bytes: number;
}

export interface ReqOpts {
  timeoutMs?: number;
  maxBytes?: number;
  accept?: string;
}

export interface HttpScope {
  lane: Lane;
  collectorId: string;
  sourceId: string;
  /** Discovery's own request cap; approaches are capped by the budget instead. */
  maxRequests?: number;
}

/** The only network path for collectors and discovery. Applies every rule in 05-crawl-rules.md. */
export class PoliteHttp {
  infra: RunInfra;
  scope: HttpScope;
  owner: string;
  log: ScopedLogger;
  counters: HttpCounters = { requests: 0, pages_visited: 0, cache_hits: 0, retries: 0, robots_blocked: 0, bytes: 0 };
  onCounts: (delta: Partial<HttpCounters>) => void = () => {};

  constructor(infra: RunInfra, scope: HttpScope, log: ScopedLogger) {
    this.infra = infra;
    this.scope = scope;
    this.owner = `${scope.collectorId}|${scope.sourceId}`;
    this.log = log;
  }

  private count(delta: Partial<HttpCounters>): void {
    for (const [k, v] of Object.entries(delta)) this.counters[k as keyof HttpCounters] += v ?? 0;
    this.onCounts(delta);
    if (delta.bytes && this.scope.lane !== 'discovery') this.infra.budget.add(this.scope.lane as Approach, 'bytes', delta.bytes);
  }

  async robots(url: string) {
    return this.infra.robotsFor(new URL(url).origin, this.scope.lane, this.scope.collectorId, this.scope.sourceId);
  }

  /** Throws RobotsDisallowedError when the URL may not be fetched. Also applies Crawl-delay to the host. */
  async checkRobots(url: string): Promise<void> {
    const parsed = new URL(url);
    const policy = await this.robots(url);
    if (!policy.allowed(url)) {
      this.count({ robots_blocked: 1 });
      this.log.warn('robots.block', `Blocked by robots.txt: ${redactUrl(url)}`);
      throw new RobotsDisallowedError(redactUrl(url), policy.blockAll);
    }
    const q = this.infra.queue(parsed.host);
    if (policy.crawlDelayMs > q.intervalMs) q.intervalMs = policy.crawlDelayMs;
  }

  checkHost(url: string): void {
    if (!this.infra.hosts.allows(url)) {
      const host = new URL(url).host;
      this.log.warn('host.refused', `Refused ${redactUrl(url)}: ${host} is not accepted for this run`);
      throw new HostRefusedError(host);
    }
  }

  async getText(url: string, opts: ReqOpts = {}): Promise<{ text: string; meta: FetchMeta }> {
    const { body, meta } = await this.request(url, opts);
    return { text: body.toString('utf8'), meta };
  }

  async getJson<T>(url: string, opts: ReqOpts = {}): Promise<{ data: T; meta: FetchMeta }> {
    const { text, meta } = await this.getText(url, opts);
    try {
      return { data: JSON.parse(text) as T, meta };
    } catch {
      throw new CrawlError('PARSE_ERROR', `Response from ${redactUrl(url)} is not JSON`);
    }
  }

  async request(url: string, opts: ReqOpts = {}, hops = 0): Promise<{ body: Buffer; meta: FetchMeta }> {
    if (this.infra.signal.aborted) throw new StoppedError();
    if (hops > 5) throw new CrawlError('HTTP_ERROR', `Too many redirects at ${redactUrl(url)}`);
    this.checkHost(url);
    const normalized = normalizeUrl(url);
    const key = `GET ${normalized} `;

    const seen = this.infra.visited.get(key);
    if (seen) {
      const stored = await seen;
      this.count({ cache_hits: 1 });
      this.log.debug('http.cache_hit', normalized);
      return { body: fs.readFileSync(stored.absolutePath), meta: { ...stored.meta, fromRunCache: true } };
    }
    const failed = this.infra.failedBefore.get(key);
    if (failed) throw new HttpError(failed.status ?? 0, `${redactUrl(url)} (already requested earlier in this run)`);

    // Registered before the first await, so a second caller for the same URL waits for this request (05 §5).
    const pending = (async () => {
      await this.checkRobots(url);
      if (this.scope.maxRequests !== undefined && this.counters.requests >= this.scope.maxRequests) {
        throw new CrawlError('LIMIT_REACHED', `Request cap ${this.scope.maxRequests} reached`);
      }
      if (this.scope.lane !== 'discovery' && this.infra.budget.left(this.scope.lane, 'bytes') <= 0) throw new BudgetExhausted('bytes');
      return this.fetchWithRetries(url, normalized, opts, hops);
    })();
    this.infra.visited.set(key, pending);
    try {
      const stored = await pending;
      return { body: fs.readFileSync(stored.absolutePath), meta: stored.meta };
    } catch (err) {
      // A request that never completed (stop, budget, this caller's cap) may be made again later.
      if (err instanceof StoppedError || err instanceof BudgetExhausted || (err instanceof CrawlError && err.message.startsWith('Request cap'))) {
        if (this.infra.visited.get(key) === pending) this.infra.visited.delete(key);
      }
      throw err;
    }
  }

  private async readBody(res: Response, maxBytes: number, url: string): Promise<Buffer> {
    const declared = Number(res.headers.get('content-length'));
    if (declared > maxBytes) {
      await res.body?.cancel();
      throw new CrawlError('LIMIT_REACHED', `${redactUrl(url)} is ${declared} bytes, over the ${maxBytes}-byte file cap`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body ?? []) {
      total += chunk.length;
      if (total > maxBytes) throw new CrawlError('LIMIT_REACHED', `${redactUrl(url)} is over the ${maxBytes}-byte file cap`);
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  private async fetchWithRetries(url: string, normalized: string, opts: ReqOpts, hops: number): Promise<StoredResponse> {
    const host = new URL(url).host;
    const q = this.infra.queue(host);
    if (q.consecutiveFailures >= CIRCUIT_THRESHOLD) throw new CircuitOpenError(host);
    const { lane, collectorId, sourceId } = this.scope;
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    let attempts = 0;
    const visit = (status: number, bytes: number, outcome: string, rawRef: string | null) =>
      this.infra.store.recordVisit({
        run_id: this.infra.runId, approach: lane, collector_id: collectorId, source_id: sourceId, url_normalized: normalized,
        method: 'GET', body_hash: '', via: 'http', status, bytes, started_at: startedAt, duration_ms: Date.now() - t0, attempts,
        outcome, raw_ref: rawRef,
      });

    let lastError: Error = new Error('no attempt made');
    let lastStatus = 0;
    while (attempts < MAX_ATTEMPTS) {
      attempts++;
      if (this.infra.signal.aborted) throw new StoppedError();
      let waitMs = 2000 * 2 ** (attempts - 1) * (0.75 + Math.random() * 0.5);
      try {
        const res = await q.run(lane, async () => {
          this.count({ requests: 1 });
          this.log.debug('http.request', redactUrl(url), { attempt: attempts });
          const r = await fetch(url, {
            redirect: 'manual',
            headers: { 'user-agent': config.userAgent, accept: opts.accept ?? '*/*' },
            signal: AbortSignal.any([this.infra.signal, AbortSignal.timeout(opts.timeoutMs ?? 120_000)]),
          });
          const body = await this.readBody(r, opts.maxBytes ?? config.maxFileBytes, url);
          return { status: r.status, headers: r.headers, body };
        }, this.infra.signal);
        lastStatus = res.status;
        this.count({ bytes: res.body.length });

        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          visit(res.status, res.body.length, 'redirect', null);
          const target = new URL(res.headers.get('location')!, url).toString();
          const final = await this.request(target, opts, hops + 1);
          return { meta: final.meta, absolutePath: path.join(this.infra.runDir, final.meta.rawRef) };
        }
        if (res.status >= 200 && res.status < 300) {
          q.consecutiveFailures = 0;
          const contentType = res.headers.get('content-type') ?? undefined;
          if (contentType?.includes('html') && CAPTCHA_PAGE.test(res.body.toString('utf8', 0, 20_000))) {
            visit(res.status, res.body.length, 'captcha', null);
            throw new CaptchaError(redactUrl(url));
          }
          const stored = this.infra.saveRaw(res.body, contentType, normalized, { lane, sourceId, owner: this.owner }, 'http', res.status, startedAt);
          visit(res.status, res.body.length, 'ok', stored.meta.rawRef);
          this.count({ pages_visited: 1 });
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
        if (res.status === 429 || res.status === 503) q.intervalMs = Math.min(q.intervalMs * 2, 60_000);
        const retryAfter = Number(res.headers.get('retry-after'));
        if (retryAfter > 0) waitMs = Math.min(retryAfter * 1000, 120_000);
        lastError = new HttpError(res.status, redactUrl(url));
      } catch (err) {
        if (err instanceof CrawlError) throw err;
        if (this.infra.signal.aborted) throw new StoppedError();
        lastError = err as Error;
      }
      if (attempts < MAX_ATTEMPTS) {
        this.count({ retries: 1 });
        this.log.warn('http.retry', `Retry ${attempts} for ${redactUrl(url)}: ${lastError.message}`);
        await sleep(waitMs, this.infra.signal);
      }
    }
    q.consecutiveFailures++;
    visit(lastStatus, 0, 'error', null);
    if (lastError instanceof HttpError) throw lastError;
    const cause = (lastError as Error & { cause?: { code?: string } }).cause?.code;
    throw new CrawlError('HTTP_ERROR', `${cause ?? lastError.message} for ${redactUrl(url)}`);
  }
}
