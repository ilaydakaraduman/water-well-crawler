import { ZipArchive } from 'archiver';
import { stringify } from 'csv-stringify/sync';
import fs from 'node:fs';
import type { Writable } from 'node:stream';
import { config } from '../config.ts';
import { KINDS, csvColumns, fileInfo, listRecords, shapeRecord, type Filters } from '../data/query.ts';
import type { EntityTable, Row, Store } from '../store/db.ts';

const BOM = '﻿';
const PAGE = 5000;

export interface ExportOptions {
  filters: Filters;
  withDocuments?: boolean;
  label: string;
}

/** Every row matching the filters for one kind, page by page so large exports don't load everything at once. */
function* rows(store: Store, f: Filters, kind: EntityTable, format: 'csv' | 'json'): Generator<Row> {
  for (let offset = 0; ; offset += PAGE) {
    const { items } = listRecords(store, { ...f, kind, format, limit: PAGE, offset, sort: 'id', order: 'asc' });
    yield* items;
    if (items.length < PAGE) return;
  }
}

const kindsOf = (f: Filters) => (f.kind ? [f.kind] : KINDS);

export function exportName(label: string, ext: string): string {
  return `wellcrawl-${label.replace(/[^A-Za-z0-9._-]+/g, '-').toLowerCase()}.${ext}`;
}

/**
 * CSV export: one CSV per kind, a manifest, and with --with-documents the stored files. Documents that may hold
 * personal data are included only when EXPORT_PERSONAL_INFO=true as well (interpretation 4).
 */
export async function exportCsvZip(store: Store, out: Writable, o: ExportOptions): Promise<Record<string, number>> {
  const zip = new ZipArchive({ zlib: { level: 6 } });
  const done = new Promise<void>((resolve, reject) => {
    out.on('close', resolve);
    out.on('finish', resolve);
    zip.on('error', reject);
  });
  zip.pipe(out);
  const counts: Record<string, number> = {};
  for (const kind of kindsOf(o.filters)) {
    const cols = csvColumns(kind);
    const lines: string[] = [BOM + stringify([cols])];
    let n = 0;
    for (const r of rows(store, o.filters, kind, 'csv')) {
      lines.push(stringify([cols.map((c) => r[c] ?? '')]));
      n++;
    }
    counts[kind] = n;
    if (n) zip.append(lines.join(''), { name: `${kind}.csv` });
  }
  const skipped = o.withDocuments ? addDocuments(store, zip, o.filters) : 0;
  zip.append(JSON.stringify(manifest(o, counts, skipped), null, 2), { name: 'manifest.json' });
  await zip.finalize();
  await done;
  return counts;
}

export function exportJson(store: Store, o: ExportOptions): Row {
  const records: Record<string, Row[]> = {};
  const counts: Record<string, number> = {};
  for (const kind of kindsOf(o.filters)) {
    records[kind] = [...rows(store, o.filters, kind, 'csv')].map((r) => shapeRecord(store, kind, r));
    counts[kind] = records[kind].length;
  }
  return { ...manifest(o, counts, 0), records };
}

function addDocuments(store: Store, zip: InstanceType<typeof ZipArchive>, f: Filters): number {
  let skipped = 0;
  for (const d of rows(store, f, 'documents', 'csv')) {
    if (d.may_contain_personal_info === 1 && !config.exportPersonalInfo) {
      skipped++;
      continue;
    }
    try {
      const info = fileInfo(store, String(d.id));
      zip.append(fs.createReadStream(info.abs), { name: `documents/${d.acquisition_method}/${d.id}-${String(info.filename).replace(/[^\w.-]+/g, '_')}` });
    } catch {
      skipped++;
    }
  }
  return skipped;
}

function manifest(o: ExportOptions, counts: Record<string, number>, documentsSkipped: number) {
  const f = o.filters;
  return {
    exportedAt: new Date().toISOString(), appVersion: config.version, label: o.label,
    filters: { day: f.day, from: f.from, to: f.to, state: f.state, county_geoid: f.geoid, runs: f.runs, sources: f.sources, acquisition_method: f.methods, kind: f.kind },
    counts, documentsIncluded: !!o.withDocuments, documentsSkippedForPersonalData: documentsSkipped,
    personalData: config.exportPersonalInfo ? 'EXPORT_PERSONAL_INFO=true: personal fields were kept' : 'Personal fields (owner, address, phone, email) were removed when collected',
  };
}
