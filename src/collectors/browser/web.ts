import { config } from '../../config.ts';
import type { GatedPage } from '../../core/browser.ts';
import type { Collector, CollectorContext } from '../../core/context.ts';
import { isGovernmentHost, registeredDomain } from '../../core/hosts.ts';
import { CrawlError, StoppedError, type CountyAssignment, type DiscoveredSource } from '../../core/types.ts';
import { normalizeUrl } from '../../core/url.ts';
import { prohibitionSnippet, sourceId } from '../../discovery/shared.ts';
import { buildSchema, countyMatches, emitRow } from '../shared/records.ts';
import { countyField } from '../shared/vocab.ts';

const KEYWORDS = /wells?\b|groundwater|ground-water|water[- ]level|aquifer|environmental[- ]health|private[- ]well|permit|gw-1|records|laserfiche|weblink|drill|boring|water quality|septic/gi;
const FILE_LINK = /\.(csv|xlsx?|zip|pdf|tiff?|jpe?g|png|geojson|kml|kmz)(\?|$)/i;
const SERVICE_LINK = /\/rest\/services\/.+\/(FeatureServer|MapServer)(\/\d+)?\/?$/i;
const ARCHIVE_LINK = /\/weblink\/|laserfiche/i;
const TERMS_LINK = /terms|disclaimer|policies|legal/i;
const SKIP_LINK = /^(mailto|tel|javascript|data):|\/(login|signin|sign-in|account|cart|calendar|events?|news)(\/|$)|facebook\.com|twitter\.com|x\.com|instagram|youtube|linkedin/i;
const MAX_FORMS = 2;
const MAX_TABLE_ROWS = 5000;

interface Link {
  href: string;
  text: string;
}
interface PageTable {
  index: number;
  caption: string;
  headers: string[];
  rows: string[][];
}

const score = (s: string) => (s.match(KEYWORDS) ?? []).length;

function readPage(page: GatedPage) {
  return page.evaluate((maxRows: number) => {
    const links = [...document.querySelectorAll('a[href]')].map((a) => ({ href: (a as HTMLAnchorElement).href, text: (a.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) }));
    const tables = [...document.querySelectorAll('table')].map((t, index) => {
      const rows = [...t.querySelectorAll('tr')].map((tr) => [...tr.querySelectorAll('th,td')].map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim()));
      const headerRow = rows.findIndex((r) => r.filter(Boolean).length >= 2);
      return { index, caption: (t.querySelector('caption')?.textContent ?? '').trim(), headers: headerRow >= 0 ? rows[headerRow] : [], rows: headerRow >= 0 ? rows.slice(headerRow + 1, headerRow + 1 + maxRows) : [] };
    }).filter((t) => t.headers.length >= 2 && t.rows.length > 0);
    const forms = [...document.querySelectorAll('form')].map((f, i) => {
      const texts = [...f.querySelectorAll('input')].filter((x) => ['text', 'search', ''].includes((x.getAttribute('type') ?? '').toLowerCase()));
      texts[0]?.setAttribute('data-wc-search', String(i));
      return { i, texts: texts.length, password: !!f.querySelector('input[type=password]'), captcha: /captcha/i.test(f.innerHTML) };
    });
    return { title: document.title, links, tables, forms };
  }, MAX_TABLE_ROWS);
}

/** County basis for rows found on a site's pages, when the rows carry none of their own. */
function siteBasis(ctx: CollectorContext): { method: CountyAssignment; detail: string } | undefined {
  const d = ctx.discovered;
  if (d?.kind === 'seed_page') return { method: 'seed_assumed', detail: `seed page given by the user for ${ctx.county.fullName}` };
  if (d?.evidence?.level === 'county') return { method: 'publisher_jurisdiction', detail: `published on the county's own website (${d.host})` };
  return undefined;
}

function emitTable(ctx: CollectorContext, t: { name: string; headers: string[]; rows: Record<string, unknown>[] }, meta: Parameters<typeof emitRow>[3]['meta'], prefix: string) {
  const fields = t.headers.map((h) => ({ name: h }));
  const schema = buildSchema(`${ctx.source.name} ${t.name}`, fields);
  if (schema.classification.kind === 'not_relevant') return 0;
  const cField = countyField(fields);
  const coords = !!(schema.maps.wells.latitude && schema.maps.wells.longitude);
  const basis = siteBasis(ctx);
  let n = 0;
  t.rows.forEach((row, i) => {
    let county = basis;
    if (cField) {
      if (!countyMatches(row[cField.name], ctx.county)) return;
      county = { method: 'record_county_field', detail: `${cField.name} = ${ctx.county.name}` };
    } else if (coords) county = { method: 'point_in_polygon', detail: 'row coordinates inside the county polygon' };
    if (!county) return;
    n += emitRow(ctx, schema, row, { meta, rawLocator: `${prefix} row ${i + 1}`, fallbackId: `${prefix} row ${i + 1}`, county });
  });
  return n;
}

/** Hands a service or archive link to the approach that handles it, recording why its host is acceptable. */
function handOffSource(ctx: CollectorContext, kind: 'arcgis_service' | 'document_archive', url: string, title: string, foundOn: string) {
  const host = new URL(url).host;
  const gov = isGovernmentHost(host, ctx.county.stateCode);
  const src: DiscoveredSource = {
    id: sourceId(kind, url), kind, url, host, title: title || host, discoveredBy: 'link', evidence: { foundOn, linkText: title },
    approach: kind === 'arcgis_service' ? 'api' : 'browser', termsDecision: gov ? 'auto_gov' : 'linked_from_gov', score: 30,
  };
  ctx.handOff(src.approach, kind === 'arcgis_service' ? 'arcgis.layers' : 'web.archive', { key: `${kind === 'arcgis_service' ? 'arcgis.layers' : 'web.archive'} ${url}`, sourceId: src.id, discovered: src, payload: { url, sourceName: src.title! } });
}

/** B1: best-first walk of one agency website or seed page (09 §5). */
export const webBrowser: Collector = {
  id: 'web.browser',
  approach: 'browser',
  name: 'Agency website browser',
  dataKinds: ['wells', 'water_levels', 'water_quality', 'documents'],
  async run(item, ctx) {
    if (!ctx.browser) throw new CrawlError('UNEXPECTED', 'Browser engine not available');
    const start = normalizeUrl(item.payload.url);
    const sites = new Set([registeredDomain(new URL(start).host)]);
    const deadline = Date.now() + config.browser.maxSiteMs;
    const level = ctx.discovered?.evidence?.level;
    const notes: string[] = [];
    const page = await ctx.browser.newPage();
    const counts = { pages: 0, records: 0, files: 0, services: 0, archives: 0, offsite: 0, forms: 0 };
    try {
      ctx.progress.phase(`Opening ${start}`);
      const startMeta = await page.goto(start, { landing: true });
      // A homepage that redirects to another domain (e.g. a short county domain) makes that domain the same site.
      sites.add(registeredDomain(new URL(page.url()).host));
      let first = await readPage(page);

      if (ctx.discovered?.terms_decision === 'auto_gov_no_terms_found') {
        const terms = first.links.find((l) => TERMS_LINK.test(`${l.text} ${l.href}`) && sites.has(registeredDomain(new URL(l.href).host)));
        if (terms) {
          const { text } = await ctx.http.getText(terms.href, { timeoutMs: 60_000 }).catch(() => ({ text: '' }));
          const snippet = prohibitionSnippet(text);
          if (snippet) throw new CrawlError('TERMS_PROHIBITED', `${terms.href}: "${snippet}"`);
          notes.push(`Terms page checked on the homepage: ${terms.href}`);
        } else notes.push('No terms page linked from the homepage.');
      }

      const queue: { url: string; depth: number; score: number }[] = [];
      const queued = new Set<string>([start]);
      const enqueue = (url: string, depth: number, s: number) => {
        let n: string;
        try {
          n = normalizeUrl(url.split('#')[0]);
        } catch {
          return;
        }
        if (queued.has(n) || depth > config.browser.maxDepth) return;
        queued.add(n);
        queue.push({ url: n, depth, score: s });
      };
      for (const p of (ctx.discovered?.evidence?.sitemapPages as string[] | undefined) ?? []) enqueue(p, 1, 50 + score(p));

      const process = async (url: string, depth: number, info: Awaited<ReturnType<typeof readPage>>, meta: Parameters<typeof emitRow>[3]['meta']) => {
        counts.pages++;
        for (const t of info.tables) {
          const rows = t.rows.map((r) => Object.fromEntries(t.headers.map((h, i) => [h || `column_${i + 1}`, r[i]])));
          counts.records += emitTable(ctx, { name: t.caption || `table ${t.index + 1}`, headers: t.headers.map((h, i) => h || `column_${i + 1}`), rows }, meta, `table ${t.index + 1}`);
        }
        for (const c of page.captured()) {
          const u = new URL(c.url);
          if (SERVICE_LINK.test(u.pathname.replace(/\/query$/, ''))) {
            handOffSource(ctx, 'arcgis_service', `${u.origin}${u.pathname.replace(/\/query$/, '').replace(/\/\d+$/, '')}`, info.title, url);
            counts.services++;
          } else if (Array.isArray(c.data) && c.data.length && typeof c.data[0] === 'object') {
            const headers = Object.keys(c.data[0] as object);
            counts.records += emitTable(ctx, { name: 'captured JSON', headers, rows: c.data as Record<string, unknown>[] }, c.meta, 'json');
          }
        }
        for (const l of info.links) {
          let u: URL;
          try {
            u = new URL(l.href);
          } catch {
            continue;
          }
          if (SKIP_LINK.test(l.href) || !/^https?:$/.test(u.protocol)) continue;
          const sameSite = sites.has(registeredDomain(u.host));
          if (SERVICE_LINK.test(u.pathname)) {
            handOffSource(ctx, 'arcgis_service', `${u.origin}${u.pathname.replace(/\/+$/, '').replace(/\/\d+$/, '')}`, l.text, url);
            counts.services++;
          } else if (ARCHIVE_LINK.test(l.href)) {
            handOffSource(ctx, 'document_archive', l.href, l.text, url);
            counts.archives++;
          } else if (FILE_LINK.test(u.pathname)) {
            if (!sameSite && !isGovernmentHost(u.host, ctx.county.stateCode)) {
              counts.offsite++;
              continue;
            }
            const discovered: DiscoveredSource | undefined = sameSite ? undefined : {
              id: sourceId('site_file', l.href), kind: 'site_file', url: l.href, host: u.host, title: l.text, discoveredBy: 'link', evidence: { foundOn: url }, approach: 'download', termsDecision: 'auto_gov', score: 10,
            };
            ctx.handOff('download', 'web.files', {
              key: `web.files ${normalizeUrl(l.href)}`, sourceId: discovered?.id ?? item.sourceId, discovered,
              payload: { url: l.href, sourceName: l.text || u.pathname.split('/').pop() || l.href, linkText: l.text, foundOn: url, siteLevel: level, publisher: ctx.source.publisher },
            });
            counts.files++;
          } else if (sameSite) {
            const s = score(`${l.text} ${u.pathname}`);
            if (s > 0 || depth === 0) enqueue(l.href, depth + 1, s * 10 - depth);
          } else counts.offsite++;
        }
        // 09 B1 step 3.4: a single-text-field public search form, on a page about wells.
        const form = info.forms.find((f) => f.texts === 1 && !f.password && !f.captcha);
        if (form && counts.forms < MAX_FORMS && score(`${info.title} ${url}`) > 0) {
          counts.forms++;
          const selector = `[data-wc-search="${form.i}"]`;
          const res = await page.fillSearch(selector, `${ctx.county.name.replace(/\s+County$/i, '')} well`).catch(() => null);
          if (res) await process(page.url(), depth + 1, await readPage(page), res);
        }
      };

      await process(start, 0, first, startMeta);
      while (queue.length && counts.pages < config.browser.maxPagesPerSite) {
        if (Date.now() > deadline) {
          notes.push(`Stopped after ${Math.round(config.browser.maxSiteMs / 60000)} minutes on this site (BROWSER_MAX_SITE_MS).`);
          break;
        }
        if (ctx.signal.aborted) throw new StoppedError();
        queue.sort((a, b) => b.score - a.score);
        const next = queue.shift()!;
        let meta;
        try {
          meta = await page.goto(next.url);
        } catch (err) {
          if ((err as { pageOnly?: boolean }).pageOnly) {
            notes.push(`Skipped ${next.url}: CAPTCHA form on that page (not solved, page left out).`);
            continue;
          }
          if (err instanceof StoppedError || (err instanceof CrawlError && (err.reasonCode === 'CAPTCHA' || err.reasonCode === 'TERMS_PROHIBITED'))) throw err;
          ctx.log.debug('browser.page', `${next.url}: ${(err as Error).message}`);
          continue;
        }
        try {
          first = await readPage(page);
        } catch (err) {
          // The page navigated (script redirect) while being read: skip it rather than fail the site.
          ctx.log.debug('browser.page', `${next.url}: ${(err as Error).message}`);
          continue;
        }
        await process(next.url, next.depth, first, meta);
        ctx.progress.tick();
      }
      if (queue.length) notes.push(`Stopped at ${config.browser.maxPagesPerSite} pages; ${queue.length} keyword links not visited.`);
    } finally {
      await page.close();
    }
    notes.push(`${counts.pages} pages, ${counts.records} records from tables and JSON, ${counts.files} files, ${counts.services} ArcGIS services and ${counts.archives} archives handed off, ${counts.offsite} off-site links dropped, ${counts.forms} search forms used.`);
    return { notes };
  },
};
