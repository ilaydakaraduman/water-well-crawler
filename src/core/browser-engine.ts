
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright';
import { config } from '../config.ts';
import type { BrowserEngine, BrowserScope, CapturedJson, GatedPage } from './browser.ts';
import type { DocumentInfo } from './documents.ts';
import { registeredDomain } from './hosts.ts';
import { CAPTCHA_PAGE, type RunInfra } from './http.ts';
import { normalizeUrl, redactUrl } from './url.ts';
import {
  BlockedError, BudgetExhausted, CaptchaError, CrawlError, HostRefusedError, HttpError, LoginRequiredError, RobotsDisallowedError, StoppedError, type FetchMeta,
} from './types.ts';

const BLOCKED_TYPES = new Set(['image', 'media', 'font']);
const ANALYTICS = /google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|newrelic|nr-data|segment\.(io|com)|clarity\.ms|adsystem/i;
const ARCGIS_HOST = /(^|\.)arcgis\.com$|(^|\.)arcgisonline\.com$/i;
const PAGE_TIMEOUT = 15_000;
const MAX_CAPTURE = 5 * 1024 * 1024;
const STEP_TIMEOUT = 30_000;

/** Every page call gets a deadline: a dialog or a page that never settles must not hang the approach. */
function withTimeout<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new CrawlError('HTTP_ERROR', `${what} timed out after ${STEP_TIMEOUT / 1000} s`)), STEP_TIMEOUT); })])
    .finally(() => clearTimeout(timer));
}

const isArcgisService = (u: URL) => ARCGIS_HOST.test(u.host) || /\/arcgis\/rest\/services\//i.test(u.pathname) || /\/rest\/services\/.+\/(Feature|Map)Server/i.test(u.pathname);

/** Playwright implementation of the browser approach's gated pages (05 §7). */
export function createBrowserEngine(infra: RunInfra): BrowserEngine {
  let browser: Promise<Browser> | null = null;
  const launch = () => (browser ??= chromium.launch({ headless: true }));

  return {
    access(scope: BrowserScope) {
      return { newPage: async () => newGatedPage(await launch(), infra, scope) };
    },
    async close() {
      if (browser) await (await browser).close().catch(() => undefined);
    },
  };
}

async function newGatedPage(browser: Browser, infra: RunInfra, scope: BrowserScope): Promise<GatedPage> {
  const { http, log } = scope;
  const context: BrowserContext = await browser.newContext({ userAgent: config.userAgent, acceptDownloads: true, serviceWorkers: 'block', javaScriptEnabled: true });
  const page: Page = await context.newPage();
  page.setDefaultTimeout(PAGE_TIMEOUT);
  page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
  let captured: CapturedJson[] = [];
  let siteDomain = '';
  let gateError: Error | null = null;

  const record = (url: string, status: number, outcome: string, rawRef: string | null, via: FetchMeta['via'], bytes = 0, started = new Date().toISOString()) =>
    infra.store.recordVisit({
      run_id: infra.runId, approach: 'browser', collector_id: scope.collectorId, source_id: scope.sourceId, url_normalized: url, method: 'GET', body_hash: '',
      via, status, bytes, started_at: started, duration_ms: 0, attempts: 1, outcome, raw_ref: rawRef,
    });

  /** Same checks as an HTTP request: host gate, robots.txt, per-host spacing. */
  const gate = async (url: string) => {
    if (infra.signal.aborted) throw new StoppedError();
    http.checkHost(url);
    await http.checkRobots(url);
    await infra.queue(new URL(url).host).run('browser', async () => undefined, infra.signal);
  };

  await context.route('**/*', async (route: Route) => {
    const req = route.request();
    const type = req.resourceType();
    let u: URL;
    try {
      u = new URL(req.url());
    } catch {
      return route.abort();
    }
    if (u.protocol === 'data:' || u.protocol === 'blob:') return route.continue();
    if (ANALYTICS.test(u.host)) return route.abort();
    if (BLOCKED_TYPES.has(type)) return route.abort();
    if (type === 'document') {
      try {
        await gate(req.url());
      } catch (err) {
        if (req.frame() === page.mainFrame()) gateError = err as Error;
        return route.abort('blockedbyclient');
      }
      return route.continue();
    }
    if (type === 'xhr' || type === 'fetch') {
      const same = siteDomain && registeredDomain(u.host) === siteDomain;
      if (!same && !isArcgisService(u)) return route.abort();
      if (!same && !http.infra.hosts.allows(req.url()) && !ARCGIS_HOST.test(u.host)) return route.abort();
      return route.continue();
    }
    return route.continue();
  });

  page.on('response', async (res) => {
    const req = res.request();
    const type = req.resourceType();
    if ((type !== 'xhr' && type !== 'fetch') || res.status() !== 200 || !/json/i.test(res.headers()['content-type'] ?? '')) return;
    try {
      const body = await res.body();
      if (body.length > MAX_CAPTURE) return;
      const data = JSON.parse(body.toString('utf8'));
      const url = normalizeUrl(res.url());
      const stored = infra.saveRaw(body, 'application/json', url, { lane: 'browser', sourceId: scope.sourceId, owner: scope.owner }, 'browser_xhr');
      record(url, 200, 'ok', stored.meta.rawRef, 'browser_xhr', body.length);
      http.count({ bytes: body.length });
      captured.push({ url, data, meta: stored.meta });
    } catch {
      // Bodies of redirected or aborted responses are not available; nothing to capture.
    }
  });

  const checkWalls = async (url: string, status: number, landing: boolean) => {
    const html = await withTimeout(page.content(), 'Reading the page').catch(() => '');
    if (CAPTCHA_PAGE.test(html) || /verify you are human|access denied/i.test(html.slice(0, 50_000))) {
      // A challenge wall (landing page, interstitial title, or a page that is little more than the challenge) stops
      // the site. A CAPTCHA widget inside an ordinary page (e.g. a newsletter form) only rules out that page.
      const textLength = await withTimeout(page.evaluate(() => document.body?.innerText.length ?? 0), 'Reading the page').catch(() => 0);
      const wall = landing || status === 403 || textLength < 1500 || /<title>\s*(just a moment|attention required|access denied|security check)/i.test(html);
      record(url, status, wall ? 'captcha' : 'captcha_widget', null, 'browser');
      throw Object.assign(new CaptchaError(redactUrl(url)), { manualUrl: url, pageOnly: !wall });
    }
    if (landing && (await page.locator('input[type=password]').count()) > 0) {
      record(url, status, 'login', null, 'browser');
      throw Object.assign(new LoginRequiredError(redactUrl(url)), { manualUrl: url });
    }
    if (status === 403) throw new BlockedError(redactUrl(url));
    if (status >= 400) throw new HttpError(status, redactUrl(url));
    return html;
  };

  /** Saves the rendered page once per URL; a URL already requested in this run is not navigated again (05 §5). */
  const snapshot = (url: string, html: string, status: number, started: string): FetchMeta => {
    const stored = infra.saveRaw(Buffer.from(html, 'utf8'), 'text/html', url, { lane: 'browser', sourceId: scope.sourceId, owner: scope.owner }, 'browser', status, started);
    infra.visited.set(`GET ${url} `, Promise.resolve(stored));
    record(url, status, 'ok', stored.meta.rawRef, 'browser', html.length, started);
    http.count({ requests: 1, pages_visited: 1, bytes: html.length });
    return stored.meta;
  };

  const settle = async (): Promise<void> => {
    await page.waitForLoadState('domcontentloaded', { timeout: PAGE_TIMEOUT }).catch(() => undefined);
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
  };

  const gp: GatedPage = {
    async goto(target, opts = {}) {
      const url = normalizeUrl(target);
      const key = `GET ${url} `;
      if (infra.visited.has(key)) {
        const stored = await infra.visited.get(key)!;
        if (stored.meta.via === 'browser') {
          http.count({ cache_hits: 1 });
          throw new CrawlError('LIMIT_REACHED', `Already visited in this run: ${redactUrl(url)}`);
        }
      }
      if (!siteDomain) siteDomain = registeredDomain(new URL(url).host);
      captured = [];
      gateError = null;
      const started = new Date().toISOString();
      let status = 0;
      try {
        const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT });
        status = res?.status() ?? 0;
      } catch (err) {
        if (gateError) throw gateError;
        if (infra.signal.aborted) throw new StoppedError();
        if (!/Timeout/i.test((err as Error).message)) throw new CrawlError('HTTP_ERROR', `${(err as Error).message.split('\n')[0]} (${redactUrl(url)})`);
      }
      if (gateError) throw gateError;
      await settle();
      const finalUrl = normalizeUrl(page.url());
      if (finalUrl !== url) {
        try {
          http.checkHost(finalUrl);
        } catch (err) {
          throw err instanceof HostRefusedError ? err : new HostRefusedError(new URL(finalUrl).host);
        }
      }
      const html = await checkWalls(finalUrl, status || 200, !!opts.landing);
      return snapshot(finalUrl, html, status || 200, started);
    },
    captured: () => captured,
    async fillSearch(selector, text) {
      const form = page.locator(selector).first();
      if (!(await form.count())) return null;
      captured = [];
      const started = new Date().toISOString();
      await form.fill(text);
      await Promise.all([page.waitForLoadState('domcontentloaded').catch(() => undefined), form.press('Enter')]);
      if (gateError) throw gateError;
      await settle();
      const url = normalizeUrl(page.url());
      const html = await checkWalls(url, 200, false);
      // Results pages are keyed by URL plus the query, so the same search is never sent twice.
      return snapshot(url.includes('?') ? url : `${url}#q=${encodeURIComponent(text)}`, html, 200, started);
    },
    async download(trigger, info) {
      if (infra.budget.left('browser', 'downloads') <= 0) throw new BudgetExhausted('downloads');
      const pending = page.waitForEvent('download', { timeout: 30_000 });
      await trigger();
      let dl;
      try {
        dl = await pending;
      } catch {
        return null;
      }
      const url = dl.url();
      try {
        http.checkHost(url);
        await http.checkRobots(url);
      } catch (err) {
        await dl.cancel().catch(() => undefined);
        if (err instanceof RobotsDisallowedError || err instanceof HostRefusedError) return null;
        throw err;
      }
      // Read through Playwright's stream: its temp file can stay locked on Windows while the browser holds it.
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of await dl.createReadStream()) {
        total += chunk.length;
        if (total > config.maxFileBytes) {
          await dl.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length > config.maxFileBytes) return null;
      const name = dl.suggestedFilename();
      const type = /\.pdf$/i.test(name) ? 'application/pdf' : /\.tiff?$/i.test(name) ? 'image/tiff' : undefined;
      http.count({ bytes: bytes.length });
      const meta = scope.documents.storeBytes(bytes, url, type, { ...info, originalFilename: info.originalFilename ?? name });
      record(normalizeUrl(url), 200, 'ok', meta.rawRef, 'browser_download', bytes.length);
      return meta;
    },
    evaluate: (fn, arg) => withTimeout(page.evaluate(fn as any, arg), 'Page script'),
    async click(selector) {
      await withTimeout(page.locator(selector).first().click({ timeout: PAGE_TIMEOUT }).then(settle), 'Click');
      if (gateError) throw gateError;
    },
    url: () => page.url(),
    async close() {
      await context.close().catch(() => undefined);
    },
  };
  void log;
  return gp;
}
