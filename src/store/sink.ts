import type { FetchMeta } from '../core/types.ts';
import type { EntityTable, Row, Store } from './db.ts';

const FLUSH_AT = 1000;

function serialize(input: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === '') continue;
    out[k] = typeof v === 'object' && v !== null ? JSON.stringify(v) : v;
  }
  return out;
}

/** Attaches provenance from FetchMeta, so a source can't forget it, and writes in batches. */
export class RecordSink {
  store: Store;
  runId: string;
  sourceId: string;
  rejected = 0;
  buffers: Record<EntityTable, Row[]> = { wells: [], water_levels: [], water_quality: [], driller_reports: [] };
  onRecord: () => void = () => {};

  constructor(store: Store, runId: string, sourceId: string) {
    this.store = store;
    this.runId = runId;
    this.sourceId = sourceId;
  }

  private add(table: EntityTable, row: Row, meta: FetchMeta, idColumn: string): void {
    if (row[idColumn] === undefined || row[idColumn] === null || row[idColumn] === '') {
      this.rejected++;
      return;
    }
    this.buffers[table].push({
      ...serialize(row),
      run_id: this.runId,
      source_id: this.sourceId,
      source_url: meta.url,
      retrieved_at: meta.requestedAt,
      raw_ref: meta.rawRef,
    });
    if (this.buffers[table].length >= FLUSH_AT) this.flushTable(table);
    this.onRecord();
  }

  well(row: Row, meta: FetchMeta): void {
    this.add('wells', row, meta, 'source_record_id');
  }
  waterLevel(row: Row, meta: FetchMeta): void {
    this.add('water_levels', row, meta, 'well_source_record_id');
  }
  waterQuality(row: Row, meta: FetchMeta): void {
    this.add('water_quality', row, meta, 'well_source_record_id');
  }

  private flushTable(table: EntityTable): void {
    this.store.insertMany(table, this.buffers[table]);
    this.buffers[table] = [];
  }

  flush(): void {
    for (const table of Object.keys(this.buffers) as EntityTable[]) this.flushTable(table);
  }

  counts(): Record<EntityTable, number> {
    const n = (t: EntityTable) => this.store.countRecords(t, this.runId, this.sourceId) + this.buffers[t].length;
    return { wells: n('wells'), water_levels: n('water_levels'), water_quality: n('water_quality'), driller_reports: n('driller_reports') };
  }
}
