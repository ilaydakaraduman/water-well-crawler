import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.ts';
import { runDirFor } from '../core/day.ts';
import type { Approach, DiscoveredSource } from '../core/types.ts';

export const SCHEMA_VERSION = 2;

/** Provenance, grouping and county columns on every record table (03 §3). */
export const SHARED_COLUMNS = [
  'run_id', 'collection_day', 'state_code', 'county_geoid', 'source_id', 'source_name', 'publisher', 'collector_id',
  'acquisition_method', 'discovered_source_id', 'source_url', 'retrieved_at', 'raw_ref', 'raw_locator',
  'county_assignment_method', 'county_assignment_detail', 'county_confidence', 'field_sources_json', 'search_text',
] as const;
const REQUIRED_SHARED = new Set(['run_id', 'collection_day', 'state_code', 'county_geoid', 'source_id', 'collector_id', 'acquisition_method',
  'source_url', 'retrieved_at', 'county_assignment_method', 'county_confidence', 'field_sources_json']);

export const WELL_COLUMNS = [
  'source_record_id', 'alt_ids_json', 'name', 'latitude', 'longitude', 'horizontal_datum_orig', 'location_accuracy',
  'location_accuracy_note', 'land_surface_elev_ft', 'elev_datum', 'well_depth_ft', 'hole_depth_ft', 'casing_json', 'screens_json',
  'aquifer_name', 'aquifer_code', 'well_use', 'well_use_orig', 'well_status', 'construction_date', 'driller_name',
  'driller_license', 'site_type_orig', 'extra_json',
];
export const LEVEL_COLUMNS = [
  'well_source_record_id', 'measured_at', 'depth_to_water_ft', 'water_level_elev_ft', 'elev_datum', 'parameter_code', 'method',
  'qualifiers', 'orig_value', 'orig_unit', 'extra_json',
];
export const QUALITY_COLUMNS = [
  'well_source_record_id', 'activity_id', 'sampled_at', 'characteristic', 'characteristic_code', 'fraction', 'value', 'value_text',
  'unit', 'detection_condition', 'detection_limit', 'detection_limit_unit', 'method', 'lab', 'qualifiers', 'extra_json',
];
export const REPORT_COLUMNS = [
  'well_source_record_id', 'report_id', 'report_type', 'completed_on', 'driller_name', 'driller_license', 'total_depth_ft',
  'yield_gpm', 'static_level_ft', 'document_ids_json', 'extra_json',
];
export const DOCUMENT_COLUMNS = [
  'url', 'original_filename', 'content_type', 'bytes', 'sha256', 'path', 'kind', 'title', 'link_text', 'found_on_url',
  'archive_path', 'archive_metadata_json', 'well_source_record_id', 'may_contain_personal_info', 'extra_json',
];

export const ENTITY_TABLES = {
  wells: WELL_COLUMNS,
  water_levels: LEVEL_COLUMNS,
  water_quality: QUALITY_COLUMNS,
  driller_reports: REPORT_COLUMNS,
  documents: DOCUMENT_COLUMNS,
} as const;
export type EntityTable = keyof typeof ENTITY_TABLES;
export const ENTITY_LIST = Object.keys(ENTITY_TABLES) as EntityTable[];
export const isEntityTable = (t: string): t is EntityTable => t in ENTITY_TABLES;
export const allColumns = (t: EntityTable) => ['id', ...SHARED_COLUMNS, ...ENTITY_TABLES[t]];

/** The column that must be present for a row to be accepted. */
export const ID_COLUMN: Record<EntityTable, string> = {
  wells: 'source_record_id', water_levels: 'well_source_record_id', water_quality: 'well_source_record_id',
  driller_reports: 'report_id', documents: 'sha256',
};

const REAL_COLUMNS = new Set([
  'latitude', 'longitude', 'land_surface_elev_ft', 'well_depth_ft', 'hole_depth_ft', 'depth_to_water_ft', 'water_level_elev_ft',
  'value', 'detection_limit', 'total_depth_ft', 'yield_gpm', 'static_level_ft',
]);
const INT_COLUMNS = new Set(['bytes', 'may_contain_personal_info']);
const colType = (c: string) => (REAL_COLUMNS.has(c) ? 'REAL' : INT_COLUMNS.has(c) ? 'INTEGER' : 'TEXT');

/** Re-processing the same raw row after a resume must not duplicate it (03 §5). */
const UNIQUE: Record<EntityTable, string> = {
  wells: '(run_id, source_id, acquisition_method, source_record_id)',
  water_levels: '(run_id, source_id, acquisition_method, raw_ref, raw_locator)',
  water_quality: '(run_id, source_id, acquisition_method, raw_ref, raw_locator)',
  driller_reports: '(run_id, source_id, acquisition_method, raw_ref, raw_locator)',
  documents: '(run_id, source_id, sha256)',
};

const ddl = (table: EntityTable) => `
  CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY,
    ${SHARED_COLUMNS.map((c) => `${c} TEXT${REQUIRED_SHARED.has(c) ? ' NOT NULL' : ''}`).join(', ')},
    ${ENTITY_TABLES[table].map((c) => `${c} ${colType(c)}`).join(', ')}
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_${table} ON ${table}${UNIQUE[table]};
  CREATE INDEX IF NOT EXISTS idx_${table}_day ON ${table}(collection_day, county_geoid);
  CREATE INDEX IF NOT EXISTS idx_${table}_run ON ${table}(run_id, source_id);
  CREATE INDEX IF NOT EXISTS idx_${table}_method ON ${table}(acquisition_method);`;

export const COUNTER_COLUMNS = [
  'requests', 'pages_visited', 'cache_hits', 'retries', 'robots_blocked', 'bytes', 'downloads', 'wells', 'water_levels',
  'water_quality', 'driller_reports', 'documents', 'records_rejected', 'out_of_area', 'personal_fields_removed', 'cache_skipped',
] as const;

export interface VisitRow {
  run_id: string; approach: string; collector_id: string; source_id: string; url_normalized: string; method: string;
  body_hash: string; via: string; status: number; bytes: number; started_at: string; duration_ms: number; attempts: number;
  outcome: string; raw_ref: string | null;
}

export type Row = Record<string, any>;

export interface WorkItemInput {
  approach: Approach;
  collector_id: string;
  key: string;
  payload: object;
  source_id: string;
  discovered_source_id?: string;
  handed_off_by?: number;
}

export class Store {
  db: DatabaseSync;
  file: string;

  constructor(file = path.join(config.dataDir, 'wellcrawl.db')) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.migrate();
  }

  private migrate(): void {
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const hasTables = (this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='runs'").get() as { n: number }).n > 0;
    if (hasTables && version < SCHEMA_VERSION) {
      throw new Error(`${this.file} uses schema ${version}. v0.2 starts with an empty database; archive the old data folder first (README: Code changes).`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, collection_day TEXT NOT NULL, timezone TEXT NOT NULL, state_code TEXT NOT NULL, state_fips TEXT NOT NULL,
        county_fips TEXT NOT NULL, county_geoid TEXT NOT NULL, county_name TEXT NOT NULL, options_json TEXT, status TEXT NOT NULL,
        started_at TEXT NOT NULL, finished_at TEXT, active_ms INTEGER DEFAULT 0, resume_count INTEGER DEFAULT 0, discovery_done INTEGER DEFAULT 0,
        budget_json TEXT, stop_requested INTEGER NOT NULL DEFAULT 0, app_version TEXT, summary_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_day ON runs(collection_day, state_code, county_geoid);
      CREATE TABLE IF NOT EXISTS run_sessions (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
        end_reason TEXT, PRIMARY KEY (run_id, seq)
      );
      CREATE TABLE IF NOT EXISTS discovered_sources (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, id TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL,
        host TEXT NOT NULL, title TEXT, publisher TEXT, discovered_by TEXT, evidence_json TEXT, approach TEXT, terms_decision TEXT,
        terms_evidence TEXT, score REAL, created_at TEXT, PRIMARY KEY (run_id, id)
      );
      CREATE TABLE IF NOT EXISTS work_items (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, approach TEXT NOT NULL,
        collector_id TEXT NOT NULL, key TEXT NOT NULL, payload_json TEXT, source_id TEXT NOT NULL, discovered_source_id TEXT,
        handed_off_by INTEGER, status TEXT NOT NULL DEFAULT 'pending', cursor_json TEXT, attempts INTEGER DEFAULT 0, reason_code TEXT,
        reason_detail TEXT, started_at TEXT, finished_at TEXT, UNIQUE (run_id, key)
      );
      CREATE INDEX IF NOT EXISTS idx_work_items ON work_items(run_id, approach, status);
      CREATE TABLE IF NOT EXISTS run_collectors (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, approach TEXT NOT NULL, collector_id TEXT NOT NULL,
        source_id TEXT NOT NULL, source_name TEXT, publisher TEXT, status TEXT NOT NULL, phase TEXT, reason_code TEXT, reason_detail TEXT,
        manual_url TEXT, started_at TEXT, finished_at TEXT, duration_ms INTEGER DEFAULT 0,
        ${COUNTER_COLUMNS.map((c) => `${c} INTEGER DEFAULT 0`).join(', ')},
        county_assignment_json TEXT, notes_json TEXT, PRIMARY KEY (run_id, approach, collector_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS page_visits (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, approach TEXT, collector_id TEXT, source_id TEXT, url_normalized TEXT NOT NULL,
        method TEXT NOT NULL, body_hash TEXT NOT NULL, via TEXT NOT NULL, status INTEGER, bytes INTEGER, started_at TEXT,
        duration_ms INTEGER, attempts INTEGER, outcome TEXT, raw_ref TEXT, UNIQUE (run_id, method, url_normalized, body_hash)
      );
      CREATE TABLE IF NOT EXISTS well_matches (
        id INTEGER PRIMARY KEY, scope TEXT NOT NULL, run_id TEXT, collection_day TEXT, county_geoid TEXT, a_id INTEGER, b_id INTEGER,
        a_source_id TEXT, a_record_id TEXT, a_method TEXT, b_source_id TEXT, b_record_id TEXT, b_method TEXT, confidence TEXT,
        rule TEXT, distance_m REAL, depth_diff_pct REAL
      );
      CREATE INDEX IF NOT EXISTS idx_matches_run ON well_matches(scope, run_id);
      CREATE INDEX IF NOT EXISTS idx_matches_day ON well_matches(scope, collection_day, county_geoid);
      CREATE TABLE IF NOT EXISTS log_events (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, time TEXT NOT NULL, level TEXT NOT NULL, approach TEXT, collector_id TEXT,
        source_id TEXT, event TEXT, msg TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_log_run ON log_events(run_id);
      ${ENTITY_LIST.map(ddl).join('\n')}
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  private update(table: string, where: string, whereArgs: (string | number)[], fields: Row): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    this.db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(',')} WHERE ${where}`)
      .run(...keys.map((k) => fields[k] ?? null), ...whereArgs);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // Runs

  createRun(row: Row): void {
    const cols = ['id', 'collection_day', 'timezone', 'state_code', 'state_fips', 'county_fips', 'county_geoid', 'county_name',
      'options_json', 'status', 'started_at', 'app_version', 'budget_json'];
    this.db.prepare(`INSERT INTO runs (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c] ?? null));
  }

  updateRun(id: string, fields: Row): void {
    this.update('runs', 'id=?', [id], fields);
  }

  getRun(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Row | undefined;
  }

  runsWithStatus(...statuses: string[]): Row[] {
    return this.db.prepare(`SELECT * FROM runs WHERE status IN (${statuses.map(() => '?').join(',')})`).all(...statuses) as Row[];
  }

  runDir(run: Row): string {
    return runDirFor(run.collection_day, run.id);
  }

  deleteRun(id: string): void {
    const run = this.getRun(id);
    if (!run) return;
    this.transaction(() => {
      for (const t of [...ENTITY_LIST, 'log_events', 'page_visits']) this.db.prepare(`DELETE FROM ${t} WHERE run_id=?`).run(id);
      this.db.prepare("DELETE FROM well_matches WHERE run_id=? OR (scope='day' AND collection_day=? AND county_geoid=?)")
        .run(id, run.collection_day, run.county_geoid);
      this.db.prepare('DELETE FROM runs WHERE id=?').run(id);
    });
    const dir = this.runDir(run);
    fs.rmSync(dir, { recursive: true, force: true });
    const dayDir = path.dirname(dir);
    if (fs.existsSync(dayDir) && !fs.readdirSync(dayDir).length) fs.rmdirSync(dayDir);
  }

  // Sessions

  openSession(runId: string, startedAt: string): number {
    const seq = ((this.db.prepare('SELECT MAX(seq) AS s FROM run_sessions WHERE run_id=?').get(runId) as { s: number | null }).s ?? 0) + 1;
    this.db.prepare('INSERT INTO run_sessions (run_id, seq, started_at) VALUES (?,?,?)').run(runId, seq, startedAt);
    return seq;
  }

  closeSession(runId: string, seq: number, endedAt: string, reason: string): void {
    this.update('run_sessions', 'run_id=? AND seq=?', [runId, seq], { ended_at: endedAt, end_reason: reason });
  }

  closeOpenSessions(runId: string, endedAt: string, reason: string): void {
    this.db.prepare('UPDATE run_sessions SET ended_at=?, end_reason=? WHERE run_id=? AND ended_at IS NULL').run(endedAt, reason, runId);
  }

  sessions(runId: string): Row[] {
    return this.db.prepare('SELECT * FROM run_sessions WHERE run_id=? ORDER BY seq').all(runId) as Row[];
  }

  // Discovery

  saveDiscovered(runId: string, s: DiscoveredSource): void {
    this.db.prepare(`INSERT INTO discovered_sources (run_id, id, kind, url, host, title, publisher, discovered_by, evidence_json, approach,
        terms_decision, terms_evidence, score, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id, id) DO UPDATE SET terms_decision=excluded.terms_decision, terms_evidence=excluded.terms_evidence,
        evidence_json=excluded.evidence_json, score=MAX(score, excluded.score)`)
      .run(runId, s.id, s.kind, s.url, s.host, s.title ?? null, s.publisher ?? null, s.discoveredBy, JSON.stringify(s.evidence), s.approach,
        s.termsDecision, s.termsEvidence ?? null, s.score, new Date().toISOString());
  }

  discovered(runId: string): Row[] {
    return this.db.prepare('SELECT * FROM discovered_sources WHERE run_id=? ORDER BY score DESC, created_at').all(runId) as Row[];
  }

  getDiscovered(runId: string, id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM discovered_sources WHERE run_id=? AND id=?').get(runId, id) as Row | undefined;
  }

  // Work items

  /** Returns the new item's id, or null when an item with this key already exists. */
  addWorkItem(runId: string, item: WorkItemInput): number | null {
    const res = this.db.prepare(`INSERT OR IGNORE INTO work_items (run_id, approach, collector_id, key, payload_json, source_id,
        discovered_source_id, handed_off_by) VALUES (?,?,?,?,?,?,?,?)`)
      .run(runId, item.approach, item.collector_id, item.key, JSON.stringify(item.payload), item.source_id,
        item.discovered_source_id ?? null, item.handed_off_by ?? null);
    return res.changes ? Number(res.lastInsertRowid) : null;
  }

  claimWorkItem(runId: string, approach: string): Row | undefined {
    return this.transaction(() => {
      const item = this.db.prepare("SELECT * FROM work_items WHERE run_id=? AND approach=? AND status='pending' ORDER BY id LIMIT 1")
        .get(runId, approach) as Row | undefined;
      if (!item) return undefined;
      this.db.prepare("UPDATE work_items SET status='running', attempts=attempts+1, started_at=COALESCE(started_at, ?) WHERE id=?")
        .run(new Date().toISOString(), item.id);
      return { ...item, status: 'running' };
    });
  }

  updateWorkItem(id: number, fields: Row): void {
    this.update('work_items', 'id=?', [id], fields);
  }

  workItems(runId: string): Row[] {
    return this.db.prepare('SELECT * FROM work_items WHERE run_id=? ORDER BY id').all(runId) as Row[];
  }

  workItemCounts(runId: string): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {};
    for (const r of this.db.prepare('SELECT approach, status, COUNT(*) AS n FROM work_items WHERE run_id=? GROUP BY approach, status').all(runId) as Row[]) {
      (out[r.approach] ??= {})[r.status] = r.n;
    }
    return out;
  }

  resetRunningItems(runId: string): void {
    this.db.prepare("UPDATE work_items SET status='pending' WHERE run_id=? AND status='running'").run(runId);
  }

  // Collectors

  ensureCollector(row: Row): void {
    this.db.prepare(`INSERT OR IGNORE INTO run_collectors (run_id, approach, collector_id, source_id, source_name, publisher, status)
      VALUES (?,?,?,?,?,?,?)`).run(row.run_id, row.approach, row.collector_id, row.source_id, row.source_name ?? null, row.publisher ?? null, row.status ?? 'pending');
  }

  updateCollector(runId: string, approach: string, collectorId: string, sourceId: string, fields: Row): void {
    this.update('run_collectors', 'run_id=? AND approach=? AND collector_id=? AND source_id=?', [runId, approach, collectorId, sourceId], fields);
  }

  addCollectorCounters(runId: string, approach: string, collectorId: string, sourceId: string, delta: Partial<Record<string, number>>): void {
    const keys = Object.keys(delta).filter((k) => delta[k]);
    if (!keys.length) return;
    this.db.prepare(`UPDATE run_collectors SET ${keys.map((k) => `${k}=${k}+?`).join(',')} WHERE run_id=? AND approach=? AND collector_id=? AND source_id=?`)
      .run(...keys.map((k) => delta[k]!), runId, approach, collectorId, sourceId);
  }

  collectors(runId: string): Row[] {
    return this.db.prepare('SELECT * FROM run_collectors WHERE run_id=? ORDER BY approach, rowid').all(runId) as Row[];
  }

  /** Records, downloads and bytes already used per approach, for budgets after a resume. */
  approachUsage(runId: string): Record<string, { records: number; downloads: number; bytes: number }> {
    const out: Record<string, { records: number; downloads: number; bytes: number }> = {};
    for (const r of this.db.prepare(`SELECT approach, SUM(wells+water_levels+water_quality+driller_reports) AS records,
        SUM(downloads) AS downloads, SUM(bytes) AS bytes FROM run_collectors WHERE run_id=? GROUP BY approach`).all(runId) as Row[]) {
      out[r.approach] = { records: r.records ?? 0, downloads: r.downloads ?? 0, bytes: r.bytes ?? 0 };
    }
    return out;
  }

  // Visits

  recordVisit(v: VisitRow): void {
    this.db.prepare(`INSERT OR IGNORE INTO page_visits (run_id, approach, collector_id, source_id, url_normalized, method, body_hash, via,
        status, bytes, started_at, duration_ms, attempts, outcome, raw_ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(v.run_id, v.approach, v.collector_id, v.source_id, v.url_normalized, v.method, v.body_hash, v.via, v.status, v.bytes,
        v.started_at, v.duration_ms, v.attempts, v.outcome, v.raw_ref);
  }

  /** Successful visits of a run, to rebuild the visited set on resume. */
  visits(runId: string): Row[] {
    return this.db.prepare('SELECT * FROM page_visits WHERE run_id=?').all(runId) as Row[];
  }

  // Logs

  addLog(runId: string, e: { time: string; level: string; approach?: string; collectorId?: string; sourceId?: string; event: string; msg: string }): void {
    this.db.prepare('INSERT INTO log_events (run_id, time, level, approach, collector_id, source_id, event, msg) VALUES (?,?,?,?,?,?,?,?)')
      .run(runId, e.time, e.level, e.approach ?? null, e.collectorId ?? null, e.sourceId ?? null, e.event, e.msg);
  }

  getLog(runId: string, opts: { level?: string; approach?: string; source?: string; after?: number; limit?: number } = {}): Row[] {
    const where = ['run_id=?'];
    const args: (string | number)[] = [runId];
    if (opts.level) { where.push('level=?'); args.push(opts.level); }
    if (opts.approach) { where.push('approach=?'); args.push(opts.approach); }
    if (opts.source) { where.push('source_id=?'); args.push(opts.source); }
    if (opts.after) { where.push('id>?'); args.push(opts.after); }
    return this.db.prepare(`SELECT * FROM log_events WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...args, opts.limit ?? 2000) as Row[];
  }

  // Records

  /** Inserts rows in one transaction and returns how many were new. Wells with a repeated ID merge non-null fields. */
  insertRecords(table: EntityTable, rows: Row[]): number {
    if (!rows.length) return 0;
    const cols = [...SHARED_COLUMNS, ...ENTITY_TABLES[table]];
    const sql = table === 'wells'
      ? `INSERT INTO wells (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})
         ON CONFLICT(run_id, source_id, acquisition_method, source_record_id) DO UPDATE SET
         ${WELL_COLUMNS.filter((c) => c !== 'source_record_id').map((c) => `${c}=COALESCE(${c}, excluded.${c})`).join(', ')}`
      : `INSERT OR IGNORE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
    const stmt = this.db.prepare(sql);
    const existing = this.db.prepare('SELECT 1 FROM wells WHERE run_id=? AND source_id=? AND acquisition_method=? AND source_record_id=?');
    return this.transaction(() => {
      let inserted = 0;
      for (const row of rows) {
        // An upsert reports a change too, so a merge is told apart by checking whether the row existed.
        if (table === 'wells') {
          const exists = existing.get(row.run_id, row.source_id, row.acquisition_method, row.source_record_id);
          stmt.run(...cols.map((c) => row[c] ?? null));
          if (!exists) inserted++;
        } else {
          inserted += Number(stmt.run(...cols.map((c) => row[c] ?? null)).changes);
        }
      }
      return inserted;
    });
  }

  getRecord(table: EntityTable, id: number): Row | undefined {
    return this.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as Row | undefined;
  }

  countRecords(table: EntityTable, where: Row = {}): number {
    const keys = Object.keys(where);
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}${keys.length ? ` WHERE ${keys.map((k) => `${k}=?`).join(' AND ')}` : ''}`)
      .get(...keys.map((k) => where[k])) as { n: number }).n;
  }

  // Matches

  replaceMatches(scope: 'run' | 'day', key: { runId?: string; day?: string; geoid?: string }, rows: Row[]): void {
    this.transaction(() => {
      if (scope === 'run') this.db.prepare("DELETE FROM well_matches WHERE scope='run' AND run_id=?").run(key.runId!);
      else this.db.prepare("DELETE FROM well_matches WHERE scope='day' AND collection_day=? AND county_geoid=?").run(key.day!, key.geoid!);
      const cols = ['scope', 'run_id', 'collection_day', 'county_geoid', 'a_id', 'b_id', 'a_source_id', 'a_record_id', 'a_method',
        'b_source_id', 'b_record_id', 'b_method', 'confidence', 'rule', 'distance_m', 'depth_diff_pct'];
      const stmt = this.db.prepare(`INSERT INTO well_matches (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
      for (const m of rows) stmt.run(...cols.map((c) => m[c] ?? null));
    });
  }

  wellsForMatching(where: { runId?: string; day?: string; geoid?: string }): Row[] {
    const cols = 'id, source_id, acquisition_method, source_record_id, alt_ids_json, latitude, longitude, well_depth_ft, location_accuracy';
    return (where.runId
      ? this.db.prepare(`SELECT ${cols} FROM wells WHERE run_id=?`).all(where.runId)
      : this.db.prepare(`SELECT ${cols} FROM wells WHERE collection_day=? AND county_geoid=?`).all(where.day!, where.geoid!)) as Row[];
  }

  documentsForMatching(where: { runId?: string; day?: string; geoid?: string }): Row[] {
    return (where.runId
      ? this.db.prepare('SELECT id, source_id, acquisition_method, sha256 FROM documents WHERE run_id=?').all(where.runId)
      : this.db.prepare('SELECT id, source_id, acquisition_method, sha256 FROM documents WHERE collection_day=? AND county_geoid=?').all(where.day!, where.geoid!)) as Row[];
  }
}
