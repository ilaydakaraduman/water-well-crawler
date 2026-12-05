import { ZipArchive } from 'archiver';
import { stringify } from 'csv-stringify/sync';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { ENTITY_TABLES, type EntityTable, type Row, type Store } from '../store/db.ts';

const TABLES = Object.keys(ENTITY_TABLES) as EntityTable[];
const COLUMNS = (t: EntityTable) => ['source_id', 'source_url', 'retrieved_at', ...ENTITY_TABLES[t], 'raw_ref'];
const BOM = '﻿';

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

function toJson(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'id' || k === 'run_id' || v === null) continue;
    if (k.endsWith('_json')) out[camel(k.slice(0, -5))] = JSON.parse(v);
    else out[camel(k)] = v;
  }
  return out;
}

function selection(store: Store, runId: string, opts: { source?: string; types?: string[] }) {
  const sources = store.getRunSources(runId).filter((s) => !opts.source || s.source_id === opts.source);
  const tables = TABLES.filter((t) => !opts.types?.length || opts.types.includes(t));
  return { sources, tables };
}

function manifest(store: Store, runId: string, sources: Row[]) {
  const run = store.getRun(runId)!;
  return {
    run: { id: run.id, state: run.state_code, county: run.county_name, countyGeoid: run.county_geoid, startedAt: run.started_at, finishedAt: run.finished_at, status: run.status, appVersion: run.app_version },
    exportedAt: new Date().toISOString(),
    sources: sources.map((s) => ({
      sourceId: s.source_id, name: s.source_name, publisher: s.publisher, homepageUrl: s.homepage_url, status: s.status,
      reason: s.reason_code ? { code: s.reason_code, detail: s.reason_detail } : null,
      counts: { wells: s.wells, waterLevels: s.water_levels, waterQuality: s.water_quality, drillerReports: s.driller_reports, documents: s.documents },
    })),
  };
}

export function exportFileName(store: Store, runId: string, ext: string, source?: string): string {
  const run = store.getRun(runId)!;
  const county = String(run.county_name).replace(/\W+/g, '-').toLowerCase();
  return `${county}-${String(run.state_code).toLowerCase()}-${runId}${source ? `-${source}` : ''}.${ext}`;
}

/** One zip with a folder per source, as in 03 §7. */
export async function exportCsvZip(store: Store, runId: string, out: Writable, opts: { source?: string; types?: string[] } = {}): Promise<void> {
  const { sources, tables } = selection(store, runId, opts);
  const zip = new ZipArchive({ zlib: { level: 6 } });
  const finished = new Promise<void>((resolve, reject) => {
    out.on('close', () => resolve());
    out.on('finish', () => resolve());
    zip.on('error', reject);
  });
  zip.pipe(out);
  zip.append(JSON.stringify(manifest(store, runId, sources), null, 2), { name: 'manifest.json' });
  for (const s of sources) {
    for (const t of tables) {
      if (!store.countRecords(t, runId, s.source_id)) continue;
      const columns = COLUMNS(t);
      const parts = [BOM + stringify([columns])];
      let batch: unknown[][] = [];
      for (const row of store.allRecords(t, runId, s.source_id)) {
        batch.push(columns.map((c) => row[c] ?? ''));
        if (batch.length >= 5000) {
          parts.push(stringify(batch));
          batch = [];
        }
      }
      if (batch.length) parts.push(stringify(batch));
      zip.append(parts.join(''), { name: `${s.source_id}/${t}.csv` });
    }
  }
  if (!opts.source) {
    const matches = store.getMatches(runId);
    if (matches.length) {
      const columns = ['a_source_id', 'a_record_id', 'b_source_id', 'b_record_id', 'confidence', 'rule', 'distance_m', 'depth_diff_pct'];
      zip.append(BOM + stringify([columns, ...matches.map((m) => columns.map((c) => m[c] ?? ''))]), { name: '_cross_source/well_matches.csv' });
    }
  }
  await zip.finalize();
  await finished;
}

/** Writes incrementally, so large runs don't build the whole document in memory. */
export async function exportJson(store: Store, runId: string, out: Writable, opts: { source?: string; types?: string[] } = {}): Promise<void> {
  const { sources, tables } = selection(store, runId, opts);
  const write = async (chunk: string) => {
    if (!out.write(chunk)) await once(out, 'drain');
  };
  const m = manifest(store, runId, sources);
  await write(`{"run":${JSON.stringify(m.run)},"sources":[`);
  for (const [i, s] of sources.entries()) {
    const head = JSON.stringify(m.sources[i]);
    await write(`${i ? ',' : ''}${head.slice(0, -1)}`);
    for (const t of tables) {
      await write(`,${JSON.stringify(camel(t))}:[`);
      let first = true;
      for (const row of store.allRecords(t, runId, s.source_id)) {
        await write(`${first ? '' : ','}${JSON.stringify(toJson(row))}`);
        first = false;
      }
      await write(']');
    }
    await write('}');
  }
  await write(`],"wellMatches":${JSON.stringify(opts.source ? [] : store.getMatches(runId).map(toJson))}}`);
  await new Promise<void>((resolve) => out.end(resolve));
}
