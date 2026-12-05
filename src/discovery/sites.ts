import { config } from '../config.ts';
import { registeredDomain } from '../core/hosts.ts';
import { normalizeUrl } from '../core/url.ts';
import type { DiscoveredSource } from '../core/types.ts';
import { FILE_EXT, prohibitionSnippet, sourceId, type DiscoveryState } from './shared.ts';

const KEYWORDS = /well|groundwater|ground-water|water-level|aquifer|environmental-health|private-well|permit|gw-1|records|laserfiche|weblink/i;
const TERMS = /terms|disclaimer|policies|policy|legal|privacy/i;
const ARCHIVE = /laserfiche|weblink/i;
const MAX_SITEMAPS = 20;
const MAX_PAGES_KEPT = 200;
const MAX_FILES_PER_SITE = 15;

/** D4: seeds classified from the URL shape only; nothing is fetched here. */
export function seeds(s: DiscoveryState): void {
  for (const raw of s.ctx.options.seedUrls ?? []) {
    let url: string;
    try {
      url = normalizeUrl(raw);
    } catch {
      s.ctx.log.warn('discovery.seed', `Ignored seed that is not a URL: ${raw}`);
      continue;
    }
    const path = new URL(url).pathname;
    const kind: DiscoveredSource['kind'] = /\/rest\/services\//i.test(path) ? 'arcgis_service' : FILE_EXT.test(path) ? 'seed_file' : ARCHIVE.test(url) ? 'document_archive' : 'seed_page';
    const approach = kind === 'arcgis_service' ? 'api' : kind === 'seed_file' ? 'download' : 'browser';
    const src: DiscoveredSource = {
      id: sourceId(kind, url), kind, url, host: new URL(url).host, title: `Seed: ${url}`, discoveredBy: 'seed', evidence: { seed: raw },
      approach, termsDecision: 'seed', score: 200,
    };
    s.found.set(src.id, src);
  }
}

interface Loc {
  url: string;
}

/** Reads <loc> entries from a sitemap or sitemap index. */
function parseSitemap(xml: string): { index: boolean; locs: Loc[] } {
  const index = /<sitemapindex[\s>]/i.test(xml);
  const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?([^<\]]+?)(?:\]\]>)?\s*<\/loc>/gi)].map((m) => ({ url: m[1].trim().replace(/&amp;/g, '&') }));
  return { index, locs };
}

/** D5 and D6 for one site: keyword pages and files from its sitemaps, then its terms page. */
async function site(s: DiscoveryState, src: DiscoveredSource): Promise<void> {
  const { log } = s.ctx;
  const origin = new URL(src.url).origin;
  const policy = await s.http.robots(src.url);
  if (policy.blockAll || !policy.allowed(src.url)) {
    src.termsDecision = 'skipped:ROBOTS_DISALLOWED';
    src.termsEvidence = policy.blockAll ?? 'robots.txt disallows the homepage';
    s.ctx.hosts.revoke(src.url);
    log.warn('discovery.site', `${src.host}: ${src.termsEvidence}`);
    return;
  }
  const queue = policy.sitemaps.length ? policy.sitemaps.map((u) => ({ url: u, depth: 0 })) : [{ url: `${origin}/sitemap.xml`, depth: 0 }];
  const pages = new Set<string>();
  const files = new Set<string>();
  let terms: string | undefined;
  let read = 0;
  while (queue.length && read < MAX_SITEMAPS && !s.ctx.infra.signal.aborted) {
    const next = queue.shift()!;
    if (!s.ctx.hosts.allows(next.url)) continue;
    read++;
    let xml: string;
    try {
      xml = (await s.http.getText(next.url, { timeoutMs: 60_000, maxBytes: 50 * 1024 ** 2 })).text;
    } catch (err) {
      log.debug('discovery.sitemap', `${next.url}: ${(err as Error).message}`);
      continue;
    }
    const { index, locs } = parseSitemap(xml);
    if (index) {
      if (next.depth < 2) queue.push(...locs.map((l) => ({ url: l.url, depth: next.depth + 1 })));
      continue;
    }
    for (const { url } of locs) {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        continue;
      }
      if (registeredDomain(u.host) !== registeredDomain(src.host)) continue;
      const path = decodeURIComponent(u.pathname);
      if (!terms && TERMS.test(path) && !FILE_EXT.test(path)) terms = url;
      if (!KEYWORDS.test(path)) continue;
      if (FILE_EXT.test(path)) files.add(url);
      else if (pages.size < MAX_PAGES_KEPT) pages.add(url);
    }
  }
  src.evidence = { ...src.evidence, sitemapsRead: read, sitemapPages: [...pages], termsPage: terms };
  log.info('discovery.sitemap', `${src.host}: ${read} sitemap file(s), ${pages.size} keyword page(s), ${files.size} file(s)`);

  if (terms) {
    try {
      const { text } = await s.http.getText(terms, { timeoutMs: 60_000 });
      const snippet = prohibitionSnippet(text);
      if (snippet) {
        src.termsDecision = 'skipped:TERMS_PROHIBITED';
        src.termsEvidence = snippet;
        s.ctx.hosts.revoke(src.url);
        log.warn('discovery.terms', `${src.host}: terms page prohibits automated access: "${snippet}"`);
        return;
      }
      src.termsEvidence = `No prohibition found in ${terms}`;
    } catch (err) {
      src.termsEvidence = `Terms page ${terms} unreadable: ${(err as Error).message}`;
    }
  } else if (src.termsDecision === 'auto_gov') {
    src.termsDecision = 'auto_gov_no_terms_found';
    src.termsEvidence = 'No terms page in the sitemap; the browser approach checks the homepage before crawling.';
  }

  for (const url of [...files].slice(0, MAX_FILES_PER_SITE)) {
    const kind: DiscoveredSource['kind'] = 'site_file';
    const id = sourceId(kind, url);
    s.found.set(id, {
      id, kind, url, host: new URL(url).host, title: decodeURIComponent(new URL(url).pathname.split('/').pop() ?? url), publisher: src.publisher,
      discoveredBy: 'sitemap', evidence: { site: src.id, level: src.evidence.level }, approach: 'download', termsDecision: src.termsDecision === 'seed' ? 'seed' : 'auto_gov', score: src.score - 1,
    });
  }
  for (const url of pages) {
    if (!ARCHIVE.test(url)) continue;
    const id = sourceId('document_archive', url);
    s.found.set(id, {
      id, kind: 'document_archive', url, host: new URL(url).host, title: `Document archive on ${src.host}`, publisher: src.publisher,
      discoveredBy: 'sitemap', evidence: { site: src.id }, approach: 'browser', termsDecision: src.termsDecision === 'seed' ? 'seed' : 'auto_gov', score: src.score,
    });
  }
}

/** D5 + D6 for the top sites, county sites first. */
export async function siteMaps(s: DiscoveryState): Promise<void> {
  const sites = [...s.found.values()]
    .filter((f) => (f.kind === 'agency_site' || f.kind === 'seed_page') && !f.termsDecision.startsWith('skipped:'))
    .sort((a, b) => b.score - a.score)
    .slice(0, config.discovery.maxSites);
  for (const src of sites) {
    if (s.ctx.infra.signal.aborted) break;
    try {
      await site(s, src);
    } catch (err) {
      s.ctx.log.warn('discovery.site', `${src.host}: ${(err as Error).message}`);
    }
  }
}
