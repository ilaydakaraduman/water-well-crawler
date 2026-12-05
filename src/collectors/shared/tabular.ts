import { parse } from 'csv-parse/sync';
import { isZip, readZip } from './zip.ts';
import type { FieldInfo } from './vocab.ts';

export interface Table {
  name: string;
  fields: FieldInfo[];
  rows: Record<string, unknown>[];
  /** Feature coordinates for GeoJSON rows (same index as rows). */
  points?: ({ lat: number; lon: number } | undefined)[];
}

export type FileType = 'csv' | 'xlsx' | 'geojson' | 'zip' | 'pdf' | 'tiff' | 'jpeg' | 'png' | 'html' | 'shapefile' | 'unknown';

/** Decides the file type from its first bytes, then the content type and name (09 F3 step 1). */
export function sniff(buf: Buffer, contentType = '', name = ''): FileType {
  const head = buf.subarray(0, 8);
  if (head.subarray(0, 4).toString('latin1') === '%PDF') return 'pdf';
  if (head[0] === 0x89 && head.subarray(1, 4).toString('latin1') === 'PNG') return 'png';
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpeg';
  if ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a) || (head[0] === 0x4d && head[1] === 0x4d && head[3] === 0x2a)) return 'tiff';
  if (isZip(buf)) {
    const names = readZipNames(buf);
    if (names.includes('xl/workbook.xml')) return 'xlsx';
    if (names.some((n) => /\.shp$/i.test(n)) && !names.some((n) => /\.(csv|geojson)$/i.test(n))) return 'shapefile';
    return 'zip';
  }
  const text = buf.subarray(0, 2000).toString('utf8').trimStart();
  if (/^<(!doctype html|html)/i.test(text) || /html/.test(contentType)) return 'html';
  if (/^\{/.test(text) && /"features"\s*:/.test(buf.subarray(0, 200_000).toString('utf8'))) return 'geojson';
  if (/csv|text\/plain/.test(contentType) || /\.(csv|txt)$/i.test(name) || /^[^\n]*[,;\t][^\n]*\n/.test(text)) return 'csv';
  return 'unknown';
}

function readZipNames(buf: Buffer): string[] {
  const names: string[] = [];
  readZip(buf, (n) => {
    names.push(n);
    return false;
  });
  return names;
}

export function parseCsv(text: string, name: string): Table {
  const delimiter = [',', ';', '\t', '|'].map((d) => [d, (text.split('\n')[0].match(new RegExp(`\\${d}`, 'g')) ?? []).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows = parse(text, { columns: true, skip_empty_lines: true, relax_quotes: true, relax_column_count: true, bom: true, delimiter, trim: true }) as Record<string, string>[];
  const header = rows.length ? Object.keys(rows[0]) : [];
  return { name, fields: header.map((h) => ({ name: h })), rows };
}

const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const colIndex = (ref: string) => [...ref.replace(/\d+/g, '')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

/** Minimal XLSX reader: first worksheet, shared and inline strings, numbers as numbers. */
export function parseXlsx(buf: Buffer, name: string): Table {
  const files = new Map(readZip(buf, (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(n)).map((e) => [e.name, e.data.toString('utf8')]));
  const workbook = files.get('xl/workbook.xml') ?? '';
  const firstSheet = workbook.match(/<sheet\b[^>]*r:id="([^"]+)"/)?.[1];
  const rels = files.get('xl/_rels/workbook.xml.rels') ?? '';
  const target = firstSheet ? rels.match(new RegExp(`<Relationship\\b[^>]*Id="${firstSheet}"[^>]*Target="([^"]+)"`))?.[1] ?? rels.match(new RegExp(`Target="([^"]+)"[^>]*Id="${firstSheet}"`))?.[1] : undefined;
  const sheetPath = target ? `xl/${target.replace(/^\/?xl\//, '').replace(/^\//, '')}` : [...files.keys()].find((k) => k.startsWith('xl/worksheets/'));
  const sheet = (sheetPath && files.get(sheetPath)) || '';
  const shared = [...(files.get('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unxml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const grid: unknown[][] = [];
  for (const [, rowXml] of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: unknown[] = [];
    for (const [, attrs, body] of rowXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attrs.match(/r="([A-Z]+\d+)"/)?.[1];
      const type = attrs.match(/t="([^"]+)"/)?.[1];
      const v = body?.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let value: unknown = v;
      if (type === 's') value = shared[Number(v)];
      else if (type === 'inlineStr') value = unxml([...(body ?? '').matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(''));
      else if (type === 'str') value = v === undefined ? undefined : unxml(v);
      else if (type === 'b') value = v === '1';
      else if (v !== undefined && v !== '' && Number.isFinite(Number(v))) value = Number(v);
      row[ref ? colIndex(ref) : row.length] = value;
    }
    grid.push(row);
  }
  const headerIdx = grid.findIndex((r) => r.filter((c) => typeof c === 'string' && c.trim()).length >= 2);
  if (headerIdx < 0) return { name, fields: [], rows: [] };
  const header = grid[headerIdx].map((h, i) => (typeof h === 'string' && h.trim() ? h.trim() : `column_${i + 1}`));
  const rows = grid.slice(headerIdx + 1).filter((r) => r.some((c) => c !== undefined && c !== '')).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
  return { name, fields: header.map((h) => ({ name: h })), rows };
}

export function parseGeoJson(text: string, name: string): Table {
  const data = JSON.parse(text) as { features?: { properties?: Record<string, unknown>; geometry?: { type: string; coordinates: any } }[] };
  const feats = data.features ?? [];
  const keys = new Set<string>();
  for (const f of feats.slice(0, 500)) for (const k of Object.keys(f.properties ?? {})) keys.add(k);
  return {
    name, fields: [...keys].map((k) => ({ name: k })), rows: feats.map((f) => f.properties ?? {}),
    points: feats.map((f) => (f.geometry?.type === 'Point' && Array.isArray(f.geometry.coordinates) ? { lon: Number(f.geometry.coordinates[0]), lat: Number(f.geometry.coordinates[1]) } : undefined)),
  };
}

/** Tables inside a data file. Shapefiles, geodatabases, PDFs and images have none in v0.2. */
export function readTables(buf: Buffer, type: FileType, name: string): Table[] {
  if (type === 'csv') return [parseCsv(buf.toString('utf8'), name)];
  if (type === 'xlsx') return [parseXlsx(buf, name)];
  if (type === 'geojson') return [parseGeoJson(buf.toString('utf8'), name)];
  if (type === 'zip') {
    return readZip(buf, (n) => /\.(csv|geojson|json|xlsx)$/i.test(n) && !n.startsWith('__MACOSX')).slice(0, 10).flatMap((e) => {
      const inner = sniff(e.data, '', e.name);
      return inner === 'csv' || inner === 'geojson' || inner === 'xlsx' ? readTables(e.data, inner, e.name) : [];
    });
  }
  return [];
}
