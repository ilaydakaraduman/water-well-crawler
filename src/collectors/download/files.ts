import type { Collector, CollectorContext, WorkItem } from '../../core/context.ts';
import type { DocumentInfo } from '../../core/documents.ts';
import { CrawlError, type CountyAssignment } from '../../core/types.ts';
import { buildSchema, countyMatches, emitRow } from '../shared/records.ts';
import { readTables, sniff } from '../shared/tabular.ts';
import { countyField } from '../shared/vocab.ts';

type Basis = { method: CountyAssignment; detail: string };
const DOC_EXT = /\.(pdf|tiff?|jpe?g|png)(\?|$)/i;
const WELL_TEXT = /\bwells?\b|groundwater|ground water|gw-?1|aquifer|boring|borehole|drill|water (quality|level|supply|test)|private water/i;

/** Document kind from link text, title and URL (09 F3 step 2). */
export function documentKind(text: string): DocumentInfo['kind'] {
  if (/\bgw-?1\b|well (completion|construction) (record|report|form)|driller'?s? (log|report)|well record/i.test(text)) return 'driller_report';
  if (/geophys/i.test(text)) return 'geophysical_log';
  if (/well log|boring log|litholog|bore ?log/i.test(text)) return 'well_log';
  if (/\bmap\b|\.tiff?$/i.test(text)) return 'map';
  return 'other';
}

/** The county basis that holds for the whole file, if any. Rows can still carry their own. */
function fileBasis(item: WorkItem, ctx: CollectorContext, text: string): Basis | undefined {
  const p = item.payload;
  if (p.county?.method) return p.county as Basis;
  const d = ctx.discovered;
  if (d?.kind === 'seed_file') return { method: 'seed_assumed', detail: `seed URL given by the user for ${ctx.county.fullName}` };
  if (p.siteLevel === 'county' || d?.evidence?.level === 'county') return { method: 'publisher_jurisdiction', detail: `file published on the county's own website (${new URL(p.foundOn ?? p.url).host})` };
  const name = ctx.county.name.replace(/\s+County$/i, '');
  if (new RegExp(`\b${name.replace(/[^A-Za-z ]/g, '')}\b`, 'i').test(text)) return { method: 'search_context', detail: `link text, title or URL names ${ctx.county.name}` };
  return undefined;
}

async function processFile(item: WorkItem, ctx: CollectorContext) {
  const p = item.payload;
  const url = String(p.url);
  const context = [p.linkText, p.sourceName, p.title, decodeURIComponent(url)].filter(Boolean).join(' ');
  const basis = fileBasis(item, ctx, context);
  if (DOC_EXT.test(new URL(url).pathname) && !basis) {
    throw new CrawlError('NOT_RELEVANT', `Document not tied to ${ctx.county.fullName} (no county in its link, title or publisher): ${url}`);
  }
  // Documents from archives are chosen by their metadata; others must be about wells or groundwater.
  if (DOC_EXT.test(new URL(url).pathname) && !p.archiveMetadata && !p.docKind && !WELL_TEXT.test(context)) {
    throw new CrawlError('NOT_RELEVANT', `Document is not about wells or groundwater (link "${String(p.linkText ?? '').slice(0, 80)}"): ${url}`);
  }
  ctx.progress.phase(`Downloading ${url}`);
  const { body, meta } = await ctx.http.request(url, { timeoutMs: 600_000 });
  const name = p.originalFilename ?? (decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '') || p.sourceName);
  const type = sniff(body, meta.contentType, name);
  const notes: string[] = [];
  if (type === 'html') throw new CrawlError('NOT_RELEVANT', `${url} is a web page, not a file; the browser approach handles pages`);

  const docInfo = (kind: DocumentInfo['kind'], county: Basis): DocumentInfo => ({
    kind, title: p.title ?? p.sourceName, linkText: p.linkText, foundOnUrl: p.foundOn, archivePath: p.archivePath, archiveMetadata: p.archiveMetadata,
    wellSourceRecordId: p.wellSourceRecordId, originalFilename: name, county,
  });

  if (type === 'pdf' || type === 'tiff' || type === 'jpeg' || type === 'png') {
    if (!basis) throw new CrawlError('NOT_RELEVANT', `Document not tied to ${ctx.county.fullName}: ${url}`);
    const kind = (p.docKind as DocumentInfo['kind']) ?? documentKind(context);
    const sha = ctx.documents.register(meta, docInfo(kind, basis));
    if (kind === 'driller_report') {
      ctx.records.drillerReport({
        report_id: p.archiveMetadata?.permit ?? p.archiveMetadata?.wellNumber ?? name, report_type: 'driller_report', well_source_record_id: p.wellSourceRecordId,
        completed_on: p.archiveMetadata?.date, document_ids_json: [sha], extra_json: { linkText: p.linkText, foundOn: p.foundOn },
      }, { meta, rawLocator: 'file', county: basis, fieldSources: { report_id: p.archiveMetadata ? 'archive metadata' : 'file name', document_ids_json: 'sha256 of the stored file' } });
    }
    return { notes: [`Stored ${type.toUpperCase()} document (${kind}).`] };
  }

  const tables = readTables(body, type, name);
  const fileCounty = basis ?? { method: 'search_context' as CountyAssignment, detail: 'data file from an accepted government source; rows are assigned individually' };
  ctx.documents.register(meta, docInfo('data_file', fileCounty));
  if (!tables.length) return { notes: [`Stored ${type} file without records (${type === 'shapefile' ? 'shapefiles are stored only in v0.2' : 'no table found'}).`] };

  for (const table of tables) {
    const schema = buildSchema(`${p.sourceName ?? ''} ${table.name}`, table.fields);
    if (schema.classification.kind === 'not_relevant') {
      notes.push(`${table.name}: not well, level or quality data (${table.rows.length} rows ignored).`);
      continue;
    }
    const cField = countyField(table.fields);
    const hasCoords = !!(schema.maps.wells.latitude && schema.maps.wells.longitude) || !!table.points?.some(Boolean);
    let emitted = 0;
    let skipped = 0;
    table.rows.forEach((row, i) => {
      let county: Basis | undefined;
      if (cField) {
        if (!countyMatches(row[cField.name], ctx.county)) {
          skipped++;
          return;
        }
        county = { method: 'record_county_field', detail: `${cField.name} = ${ctx.county.name}` };
      } else if (hasCoords) {
        county = { method: 'point_in_polygon', detail: 'row coordinates inside the county polygon' };
      } else county = basis;
      if (!county) {
        skipped++;
        return;
      }
      emitted += emitRow(ctx, schema, row, { meta, rawLocator: `${table.name}:${i + 2}`, fallbackId: `${table.name}:row ${i + 2}`, point: table.points?.[i], county });
    });
    notes.push(`${table.name}: ${table.rows.length} rows (${schema.classification.kind}), ${emitted} records${skipped ? `, ${skipped} rows not for this county or without a county basis` : ''}.`);
  }
  return { notes };
}

export const arcgisFiles: Collector = {
  id: 'arcgis.files',
  approach: 'download',
  name: 'ArcGIS file items',
  dataKinds: ['wells', 'water_levels', 'water_quality'],
  run: processFile,
};

export const webFiles: Collector = {
  id: 'web.files',
  approach: 'download',
  name: 'Website files',
  dataKinds: ['wells', 'water_levels', 'water_quality', 'driller_reports', 'documents'],
  run: processFile,
};
