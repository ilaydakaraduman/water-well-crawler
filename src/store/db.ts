import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.ts';

const PROVENANCE = ['run_id', 'source_id', 'source_url', 'retrieved_at', 'raw_ref'];

export const WELL_COLUMNS = [
  'source_record_id', 'alt_ids_json', 'name', 'latitude', 'longitude', 'horizontal_datum_orig', 'location_accuracy',
  'location_accuracy_note', 'county_geoid', 'land_surface_elev_ft', 'elev_datum', 'well_depth_ft', 'hole_depth_ft',
  'casing_json', 'screens_json', 'aquifer_name', 'aquifer_code', 'well_use', 'well_use_orig', 'well_status',
  'construction_date', 'driller_name', 'driller_license', 'site_type_orig', 'extra_json',
];
export const LEVEL_COLUMNS = [
  'well_source_record_id', 'measured_at', 'depth_to_water_ft', 'water_level_elev_ft', 'elev_datum', 'parameter_code',
  'method', 'qualifiers', 'orig_value', 'orig_unit', 'extra_json',
];
export const QUALITY_COLUMNS = [
  'well_source_record_id', 'activity_id', 'sampled_at', 'characteristic', 'characteristic_code', 'fraction', 'value',
  'value_text', 'unit', 'detection_condition', 'detection_limit', 'detection_limit_unit', 'method', 'lab', 'qualifiers',
  'extra_json',
];
export const REPORT_COLUMNS = [
  'well_source_record_id', 'report_id', 'report_type', 'completed_on', 'driller_name', 'driller_license',
  'total_depth_ft', 'yield_gpm', 'static_level_ft', 'lithology_json', 'document_ids_json', 'extra_json',
];

export const ENTITY_TABLES = {
  wells: WELL_COLUMNS,
  water_levels: LEVEL_COLUMNS,
  water_quality: QUALITY_COLUMNS,
  driller_reports: REPORT_COLUMNS,
} as const;
export type EntityTable = keyof typeof ENTITY_TABLES;
export const isEntityTable = (t: string): t is EntityTable => t in ENTITY_TABLES;

const REAL_COLUMNS = new Set([
  'latitude', 'longitude', 'land_surface_elev_ft', 'well_depth_ft', 'hole_depth_ft', 'depth_to_water_ft',
  'water_level_elev_ft', 'value', 'detection_limit', 'total_depth_ft', 'yield_gpm', 'static_level_ft',
]);
const ddl = (table: string, cols: readonly string[], extra = '') => `
  CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY,
    ${PROVENANCE.map((c) => `${c} TEXT${c === 'raw_ref' ? '' : ' NOT NULL'}`).join(', ')},
    ${cols.map((c) => `${c} ${REAL_COLUMNS.has(c) ? 'REAL' : 'TEXT'}`).join(', ')}${extra}
  );
  CREATE INDEX IF NOT EXISTS idx_${table}_run_source ON ${table}(run_id, source_id);`;

export interface VisitRow {
  run_id: string; source_id: string; url_normalized: string; method: string; body_hash: string; via: string;
  status: number; bytes: number; started_at: string; duration_ms: number; attempts: number; outcome: string;
  raw_ref: string | null;
}

export type Row = Record<string, any>;

export class Store {
  db: DatabaseSync;

  constructor(file = path.join(config.dataDir, 'wellcrawl.db')) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, state_code TEXT NOT NULL, state_fips TEXT NOT NULL, county_fips TEXT NOT NULL,
        county_geoid TEXT NOT NULL, county_name TEXT NOT NULL, options_json TEXT, status TEXT NOT NULL,
        started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER, app_version TEXT, summary_json TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS run_sources (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, source_id TEXT NOT NULL, source_name TEXT,
        publisher TEXT, homepage_url TEXT, access TEXT, adapter TEXT, status TEXT NOT NULL, phase TEXT, reason_code TEXT,
        reason_detail TEXT, manual_url TEXT, started_at TEXT, finished_at TEXT, duration_ms INTEGER,
        requests INTEGER DEFAULT 0, pages_visited INTEGER DEFAULT 0, cache_hits INTEGER DEFAULT 0, retries INTEGER DEFAULT 0,
        robots_blocked INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0, wells INTEGER DEFAULT 0, water_levels INTEGER DEFAULT 0,
        water_quality INTEGER DEFAULT 0, driller_reports INTEGER DEFAULT 0, documents INTEGER DEFAULT 0,
        records_rejected INTEGER DEFAULT 0, out_of_area INTEGER DEFAULT 0, notes_json TEXT,
        PRIMARY KEY (run_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS page_visits (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, source_id TEXT NOT NULL, url_normalized TEXT NOT NULL, method TEXT NOT NULL,
        body_hash TEXT NOT NULL, via TEXT NOT NULL, status INTEGER, bytes INTEGER, started_at TEXT, duration_ms INTEGER,
        attempts INTEGER, outcome TEXT, raw_ref TEXT,
        UNIQUE (run_id, method, url_normalized, body_hash)
      );
      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, source_id TEXT NOT NULL, url TEXT NOT NULL, retrieved_at TEXT NOT NULL,
        kind TEXT, title TEXT, content_type TEXT, bytes INTEGER, sha256 TEXT, path TEXT, well_source_record_id TEXT
      );
      CREATE TABLE IF NOT EXISTS well_matches (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, a_source_id TEXT, a_record_id TEXT, b_source_id TEXT, b_record_id TEXT,
        confidence TEXT, rule TEXT, distance_m REAL, depth_diff_pct REAL
      );
      CREATE TABLE IF NOT EXISTS log_events (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, time TEXT NOT NULL, level TEXT NOT NULL, source_id TEXT, event TEXT, msg TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_log_run ON log_events(run_id);
      ${ddl('wells', WELL_COLUMNS, ', UNIQUE (run_id, source_id, source_record_id)')}
      ${ddl('water_levels', LEVEL_COLUMNS)}
      ${ddl('water_quality', QUALITY_COLUMNS)}
      ${ddl('driller_reports', REPORT_COLUMNS)}
    `);
  }

  createRun(row: Row): void {
    this.db.prepare(`INSERT INTO runs (id, state_code, state_fips, county_fips, county_geoid, county_name, options_json, status, started_at, app_version)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.state_code, row.state_fips, row.county_fips, row.county_geoid, row.county_name,
      row.options_json, row.status, row.started_at, row.app_version);
  }

  updateRun(id: string, fields: Row): void {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE runs SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`).run(...keys.map((k) => fields[k]), id);
  }

  getRun(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Row | undefined;
  }

  listRuns(opts: { state?: string; status?: string; limit?: number; offset?: number } = {}): Row[] {
    const where: string[] = [];
    const args: string[] = [];
    if (opts.state) { where.push('state_code=?'); args.push(opts.state); }
    if (opts.status) { where.push('status=?'); args.push(opts.status); }
    return this.db.prepare(`SELECT r.*,
        (SELECT COUNT(*) FROM run_sources s WHERE s.run_id=r.id AND s.status IN ('completed','truncated')) AS sources_ok,
        (SELECT COUNT(*) FROM run_sources s WHERE s.run_id=r.id AND s.status='skipped') AS sources_skipped,
        (SELECT COUNT(*) FROM run_sources s WHERE s.run_id=r.id AND s.status='failed') AS sources_failed,
        (SELECT COALESCE(SUM(wells+water_levels+water_quality+driller_reports),0) FROM run_sources s WHERE s.run_id=r.id) AS total_records
      FROM runs r ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
      .all(...args, opts.limit ?? 50, opts.offset ?? 0) as Row[];
  }

  deleteRun(id: string): void {
    for (const t of ['wells', 'water_levels', 'water_quality', 'driller_reports', 'documents', 'well_matches', 'log_events', 'page_visits', 'run_sources']) {
      this.db.prepare(`DELETE FROM ${t} WHERE run_id=?`).run(id);
    }
    this.db.prepare('DELETE FROM runs WHERE id=?').run(id);
    fs.rmSync(path.join(config.dataDir, 'runs', id), { recursive: true, force: true });
  }

  addRunSource(row: Row): void {
    this.db.prepare(`INSERT INTO run_sources (run_id, source_id, source_name, publisher, homepage_url, access, adapter, status)
      VALUES (?,?,?,?,?,?,?,?)`).run(row.run_id, row.source_id, row.source_name, row.publisher, row.homepage_url, row.access, row.adapter, row.status);
  }

  updateRunSource(runId: string, sourceId: string, fields: Row): void {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE run_sources SET ${keys.map((k) => `${k}=?`).join(',')} WHERE run_id=? AND source_id=?`)
      .run(...keys.map((k) => fields[k] ?? null), runId, sourceId);
  }

  getRunSources(runId: string): Row[] {
    return this.db.prepare('SELECT * FROM run_sources WHERE run_id=? ORDER BY rowid').all(runId) as Row[];
  }

  recordVisit(v: VisitRow): void {
    this.db.prepare(`INSERT OR IGNORE INTO page_visits (run_id, source_id, url_normalized, method, body_hash, via, status, bytes, started_at, duration_ms, attempts, outcome, raw_ref)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(v.run_id, v.source_id, v.url_normalized, v.method, v.body_hash, v.via, v.status, v.bytes,
      v.started_at, v.duration_ms, v.attempts, v.outcome, v.raw_ref);
  }

  addLog(runId: string, time: string, level: string, sourceId: string | undefined, event: string, msg: string): void {
    this.db.prepare('INSERT INTO log_events (run_id, time, level, source_id, event, msg) VALUES (?,?,?,?,?,?)')
      .run(runId, time, level, sourceId ?? null, event, msg);
  }

  getLog(runId: string, opts: { level?: string; source?: string; after?: number; limit?: number } = {}): Row[] {
    const where = ['run_id=?'];
    const args: (string | number)[] = [runId];
    if (opts.level) { where.push('level=?'); args.push(opts.level); }
    if (opts.source) { where.push('source_id=?'); args.push(opts.source); }
    if (opts.after) { where.push('id>?'); args.push(opts.after); }
    return this.db.prepare(`SELECT * FROM log_events WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...args, opts.limit ?? 2000) as Row[];
  }

  /** Inserts rows in one transaction. Wells with a repeated ID merge non-null fields. */
  insertMany(table: EntityTable, rows: Row[]): void {
    if (!rows.length) return;
    const cols = [...PROVENANCE, ...ENTITY_TABLES[table]];
    const conflict = table === 'wells'
      ? ` ON CONFLICT(run_id, source_id, source_record_id) DO UPDATE SET ${WELL_COLUMNS.filter((c) => c !== 'source_record_id')
        .map((c) => `${c}=COALESCE(excluded.${c}, ${c})`).join(', ')}`
      : '';
    const stmt = this.db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})${conflict}`);
    this.db.exec('BEGIN');
    try {
      for (const row of rows) stmt.run(...cols.map((c) => row[c] ?? null));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  countRecords(table: EntityTable, runId: string, sourceId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=? AND source_id=?`).get(runId, sourceId) as { n: number }).n;
  }

  queryRecords(table: EntityTable, runId: string, opts: { source?: string; page?: number; pageSize?: number; sort?: string; dir?: string; q?: string }): { rows: Row[]; total: number } {
    const columns = [...PROVENANCE, ...ENTITY_TABLES[table]];
    const where = ['run_id=?'];
    const args: (string | number)[] = [runId];
    if (opts.source) { where.push('source_id=?'); args.push(opts.source); }
    if (opts.q) {
      const search = { wells: ['source_record_id', 'name', 'aquifer_name', 'well_status', 'well_use_orig'],
        water_levels: ['well_source_record_id'], water_quality: ['well_source_record_id', 'characteristic'],
        driller_reports: ['well_source_record_id', 'driller_name'] }[table];
      where.push(`(${search.map((c) => `${c} LIKE ?`).join(' OR ')})`);
      for (let i = 0; i < search.length; i++) args.push(`%${opts.q}%`);
    }
    const clause = where.join(' AND ');
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${clause}`).get(...args) as { n: number }).n;
    const sort = opts.sort && columns.includes(opts.sort) ? opts.sort : 'id';
    const dir = opts.dir === 'desc' ? 'DESC' : 'ASC';
    const pageSize = Math.min(opts.pageSize ?? 50, 500);
    const offset = Math.max((opts.page ?? 1) - 1, 0) * pageSize;
    const rows = this.db.prepare(`SELECT * FROM ${table} WHERE ${clause} ORDER BY ${sort} ${dir} LIMIT ? OFFSET ?`).all(...args, pageSize, offset) as Row[];
    return { rows, total };
  }

  allRecords(table: EntityTable, runId: string, sourceId: string): Iterable<Row> {
    return this.db.prepare(`SELECT * FROM ${table} WHERE run_id=? AND source_id=? ORDER BY id`).iterate(runId, sourceId) as Iterable<Row>;
  }

  getMatches(runId: string): Row[] {
    return this.db.prepare('SELECT * FROM well_matches WHERE run_id=?').all(runId) as Row[];
  }

  insertMatches(rows: Row[]): void {
    if (!rows.length) return;
    const stmt = this.db.prepare(`INSERT INTO well_matches (run_id, a_source_id, a_record_id, b_source_id, b_record_id, confidence, rule, distance_m, depth_diff_pct)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    this.db.exec('BEGIN');
    for (const m of rows) stmt.run(m.run_id, m.a_source_id, m.a_record_id, m.b_source_id, m.b_record_id, m.confidence, m.rule, m.distance_m ?? null, m.depth_diff_pct ?? null);
    this.db.exec('COMMIT');
  }

  wellsForMatching(runId: string): Row[] {
    return this.db.prepare('SELECT source_id, source_record_id, alt_ids_json, latitude, longitude, well_depth_ft, location_accuracy FROM wells WHERE run_id=?').all(runId) as Row[];
  }
}
