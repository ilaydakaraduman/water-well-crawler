import { isPersonalField, looksPersonalValue } from '../collectors/shared/vocab.ts';
import { BudgetExhausted, CONFIDENCE, type Approach, type RecordProvenance } from '../core/types.ts';
import { ID_COLUMN, type EntityTable, type Row, type Store } from './db.ts';

const FLUSH_AT = 1000;
const SEARCH_FIELDS = ['source_record_id', 'well_source_record_id', 'alt_ids_json', 'name', 'characteristic', 'report_id', 'title',
  'original_filename', 'aquifer_name', 'driller_name', 'link_text'];

export interface SinkScope {
  store: Store;
  run: { id: string; collection_day: string; state_code: string; county_geoid: string };
  approach: Approach;
  collectorId: string;
  source: { id: string; name: string; publisher?: string };
  discoveredSourceId?: string;
  /** Identifies this collector and source as the owner of the URLs it fetched (02 §6 rule 5). */
  owner: string;
  inCounty: (lat: number, lon: number) => boolean | undefined;
  /** Records the approach may still add; Infinity when unlimited. */
  recordsLeft: () => number;
  onCounts: (delta: Record<string, number>) => void;
  exportPersonalInfo: boolean;
}

function serialize(input: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null || v === '' || (typeof v === 'number' && !Number.isFinite(v))) continue;
    out[k] = typeof v === 'object' ? JSON.stringify(v) : v;
  }
  return out;
}

/**
 * Attaches provenance, approach, day and county assignment to every record, drops records outside the county and
 * removes personal fields (03 §3–4). Collectors cannot write records any other way.
 */
export class RecordSink {
  scope: SinkScope;
  buffers: Record<EntityTable, Row[]> = { wells: [], water_levels: [], water_quality: [], driller_reports: [], documents: [] };
  private locators = new Map<string, number>();

  constructor(scope: SinkScope) {
    this.scope = scope;
  }

  private pending(): number {
    return this.buffers.wells.length + this.buffers.water_levels.length + this.buffers.water_quality.length + this.buffers.driller_reports.length;
  }

  private stripPersonal(row: Row): boolean {
    if (this.scope.exportPersonalInfo) return false;
    let removed = false;
    const extra = row.extra_json;
    if (extra && typeof extra === 'object') {
      for (const [k, v] of Object.entries(extra)) {
        if (isPersonalField(k) || looksPersonalValue(v)) {
          delete extra[k];
          removed = true;
        }
      }
    }
    for (const k of ['name', 'title', 'link_text']) {
      if (looksPersonalValue(row[k])) {
        delete row[k];
        removed = true;
      }
    }
    return removed;
  }

  private add(table: EntityTable, input: Row, prov: RecordProvenance): void {
    const { scope } = this;
    if (prov.meta.fromRunCache && prov.meta.owner !== scope.owner) {
      scope.onCounts({ cache_skipped: 1 });
      return;
    }
    const row: Row = { ...input };
    if (row[ID_COLUMN[table]] === undefined || row[ID_COLUMN[table]] === null || row[ID_COLUMN[table]] === '') {
      scope.onCounts({ records_rejected: 1 });
      return;
    }

    let detail = prov.county.detail;
    let confidence: string = CONFIDENCE[prov.county.method];
    if (prov.county.method === 'point_in_polygon') {
      const inside = typeof row.latitude === 'number' && typeof row.longitude === 'number' ? scope.inCounty(row.latitude, row.longitude) : false;
      if (inside === false) {
        scope.onCounts({ out_of_area: 1 });
        return;
      }
      if (inside === undefined) {
        detail = `${detail} (county boundary unavailable, not verified)`;
        confidence = 'medium';
      }
    }

    if (table !== 'documents' && this.pending() >= scope.recordsLeft()) {
      this.flush();
      if (scope.recordsLeft() <= 0) throw new BudgetExhausted('records');
    }

    const personal = this.stripPersonal(row);
    if (personal) scope.onCounts({ personal_fields_removed: 1 });
    let locator = prov.rawLocator;
    if (!locator) {
      const n = (this.locators.get(prov.meta.rawRef) ?? 0) + 1;
      this.locators.set(prov.meta.rawRef, n);
      locator = `#${n}`;
    }
    const values = serialize(row);
    const search = SEARCH_FIELDS.map((f) => values[f]).filter(Boolean).concat(scope.source.name).join(' ').toLowerCase().slice(0, 2000);
    this.buffers[table].push({
      ...values,
      run_id: scope.run.id,
      collection_day: scope.run.collection_day,
      state_code: scope.run.state_code,
      county_geoid: scope.run.county_geoid,
      source_id: scope.source.id,
      source_name: scope.source.name,
      publisher: scope.source.publisher,
      collector_id: scope.collectorId,
      acquisition_method: scope.approach,
      discovered_source_id: scope.discoveredSourceId,
      source_url: prov.meta.url,
      retrieved_at: prov.meta.requestedAt,
      raw_ref: prov.meta.rawRef,
      raw_locator: locator,
      county_assignment_method: prov.county.method,
      county_assignment_detail: detail,
      county_confidence: confidence,
      field_sources_json: JSON.stringify(prov.fieldSources),
      search_text: search,
    });
    if (this.buffers[table].length >= FLUSH_AT) this.flushTable(table);
  }

  well(row: Row, prov: RecordProvenance): void {
    this.add('wells', row, prov);
  }
  waterLevel(row: Row, prov: RecordProvenance): void {
    this.add('water_levels', row, prov);
  }
  waterQuality(row: Row, prov: RecordProvenance): void {
    this.add('water_quality', row, prov);
  }
  drillerReport(row: Row, prov: RecordProvenance): void {
    this.add('driller_reports', row, prov);
  }
  /** Used by the document sink after the file is stored. */
  document(row: Row, prov: RecordProvenance): void {
    this.add('documents', row, prov);
    this.flushTable('documents');
  }

  private flushTable(table: EntityTable): void {
    if (!this.buffers[table].length) return;
    const inserted = this.scope.store.insertRecords(table, this.buffers[table]);
    this.buffers[table] = [];
    if (inserted) this.scope.onCounts({ [table]: inserted });
  }

  flush(): void {
    for (const table of Object.keys(this.buffers) as EntityTable[]) this.flushTable(table);
  }
}
