import { config } from '../../config.ts';
import type { GatedPage } from '../../core/browser.ts';
import type { Collector, CollectorContext } from '../../core/context.ts';
import { CrawlError, StoppedError, type CountyAssignment } from '../../core/types.ts';
import { documentKind } from '../download/files.ts';

const KEYWORDS = /\bwells?\b|groundwater|gw-?1|well (construction|completion)|drill|boring|water supply|private water/i;
const MAX_DOCS = 300;

interface Entry {
  docId: string;
  name: string;
  rowText: string;
  folder: string;
  found: 'browse' | 'search';
  query?: string;
}

/** Links on a WebLink listing page: folders and documents, with the text of their row. */
function readListing(page: GatedPage) {
  return page.evaluate(() => {
    const out: { kind: 'folder' | 'doc'; id: string; name: string; rowText: string; href: string }[] = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const href = (a as HTMLAnchorElement).href;
      const folder = href.match(/Browse\.aspx\?(?:[^#]*&)?(?:start)?id=(\d+)/i) ?? href.match(/\/fol\/(\d+)\//i);
      const doc = href.match(/DocView\.aspx\?(?:[^#]*&)?id=(\d+)/i) ?? href.match(/\/doc\/(\d+)\//i);
      const m = doc ?? folder;
      if (!m) continue;
      const row = a.closest('tr, [role=row], li') ?? a.parentElement;
      out.push({ kind: doc ? 'doc' : 'folder', id: m[1], name: (a.textContent ?? '').replace(/\s+/g, ' ').trim(), rowText: (row?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 500), href });
    }
    return out;
  });
}

/** B2: Laserfiche WebLink document archives, detected from the page itself (09 §5). */
export const webArchive: Collector = {
  id: 'web.archive',
  approach: 'browser',
  name: 'Document archive (Laserfiche WebLink)',
  dataKinds: ['documents', 'driller_reports'],
  async run(item, ctx) {
    if (!ctx.browser) throw new CrawlError('UNEXPECTED', 'Browser engine not available');
    const page = await ctx.browser.newPage();
    const notes: string[] = [];
    const countyName = ctx.county.name.replace(/\s+County$/i, '');
    const namesCounty = new RegExp(`\\b${countyName.replace(/[^A-Za-z ]/g, '')}\\b`, 'i');
    try {
      ctx.progress.phase('Opening archive');
      await page.goto(item.payload.url, { landing: true });
      const isWebLink = await page.evaluate(() =>
        /laserfiche/i.test(document.querySelector('meta[name=generator]')?.getAttribute('content') ?? '') || /laserfiche weblink/i.test(document.body?.innerText ?? '') || /\/weblink/i.test(location.pathname));
      if (!isWebLink) throw new CrawlError('NOT_RELEVANT', `${item.payload.url} is not a Laserfiche WebLink archive (no generator tag, footer or /WebLink/ path)`);

      const here = new URL(page.url());
      const base = here.href.match(/^(.*?\/weblink\d*)(\/|$)/i)?.[1] ?? `${here.origin}/WebLink`;
      const dbid = here.searchParams.get('dbid') ?? '0';
      const repo = here.searchParams.get('repo');
      const extra = repo ? `&repo=${encodeURIComponent(repo)}` : '';
      const entries = new Map<string, Entry>();
      const add = (e: Entry) => {
        const prev = entries.get(e.docId);
        if (!prev || (prev.found === 'search' && e.found === 'browse')) entries.set(e.docId, e);
      };

      // Browse breadth-first through folders named for the county or for wells.
      ctx.progress.phase('Browsing folders');
      const folders: { url: string; path: string; depth: number }[] = [{ url: page.url(), path: '', depth: 0 }];
      const seen = new Set<string>();
      let opened = 0;
      while (folders.length && opened < config.browser.archiveMaxFolders) {
        if (ctx.signal.aborted) throw new StoppedError();
        const f = folders.shift()!;
        if (opened > 0) {
          try {
            await page.goto(f.url);
          } catch (err) {
            if (err instanceof CrawlError && err.reasonCode === 'CAPTCHA') throw err;
            continue;
          }
        }
        opened++;
        for (const l of await readListing(page)) {
          if (l.kind === 'folder') {
            if (seen.has(l.id)) continue;
            seen.add(l.id);
            const path = `${f.path}/${l.name}`;
            if (f.depth < 6 && (namesCounty.test(path) || KEYWORDS.test(l.name) || f.depth === 0)) folders.push({ url: l.href, path, depth: f.depth + 1 });
          } else {
            add({ docId: l.id, name: l.name, rowText: l.rowText, folder: f.path, found: 'browse' });
          }
        }
      }

      // Search, when the archive offers it.
      for (const q of [`"${countyName} County" well`, `GW-1 "${countyName}"`, `"well construction" "${countyName}"`]) {
        if (ctx.signal.aborted) throw new StoppedError();
        try {
          await page.goto(`${base}/Search.aspx?dbid=${dbid}&searchcommand=${encodeURIComponent(q)}${extra}`);
        } catch (err) {
          ctx.log.debug('archive.search', `Search unavailable: ${(err as Error).message}`);
          break;
        }
        for (const l of await readListing(page)) if (l.kind === 'doc') add({ docId: l.id, name: l.name, rowText: l.rowText, folder: '', found: 'search', query: q });
      }

      // Keep entries tied to the county by their metadata, or found by the county search.
      const kept = [...entries.values()].filter((e) => namesCounty.test(`${e.folder} ${e.rowText} ${e.name}`) || e.found === 'search');
      notes.push(`${opened} folders opened, ${entries.size} entries listed, ${kept.length} kept for ${ctx.county.fullName}.`);
      const done = new Set<string>(item.cursor?.done ?? []);
      let downloaded = 0;
      let noFile = 0;
      ctx.progress.phase('Downloading documents');
      for (const e of kept.slice(0, MAX_DOCS)) {
        if (done.has(e.docId)) continue;
        if (ctx.signal.aborted) throw new StoppedError();
        const byMetadata = namesCounty.test(`${e.folder} ${e.rowText} ${e.name}`);
        const county: { method: CountyAssignment; detail: string } = byMetadata
          ? { method: 'archive_metadata', detail: `archive folder or entry metadata names ${ctx.county.name}` }
          : { method: 'search_context', detail: `found by the archive search ${e.query}` };
        const kind = documentKind(`${e.name} ${e.rowText} ${e.folder}`);
        const href = `${base}/ElectronicFile.aspx?docid=${e.docId}&dbid=${dbid}${extra}`;
        const meta = await download(page, href, ctx, {
          kind, title: e.name, archivePath: `${e.folder}/${e.name}`, archiveMetadata: { entry: e.name, row: e.rowText, folder: e.folder, docId: e.docId, foundBy: e.found },
          mayContainPersonalInfo: true, county, foundOnUrl: page.url(),
        });
        done.add(e.docId);
        ctx.checkpoint({ done: [...done] });
        if (!meta) {
          noFile++;
          continue;
        }
        downloaded++;
        if (kind === 'driller_report') {
          ctx.records.drillerReport({
            report_id: e.name, report_type: 'driller_report', document_ids_json: [meta.sha256], extra_json: { archiveRow: e.rowText, folder: e.folder },
          }, { meta, rawLocator: `doc ${e.docId}`, county, fieldSources: { report_id: 'archive entry name', document_ids_json: 'sha256 of the downloaded file' } });
        }
      }
      notes.push(`${downloaded} documents downloaded, ${noFile} entries without an electronic file (scanned pages need the viewer's PDF export, not automated in v0.2).`);
    } finally {
      await page.close();
    }
    return { notes };
  },
};

function download(page: GatedPage, href: string, _ctx: CollectorContext, info: Parameters<GatedPage['download']>[1]) {
  return page.download(() => page.evaluate((h: string) => {
    window.location.href = h;
  }, href), info);
}
