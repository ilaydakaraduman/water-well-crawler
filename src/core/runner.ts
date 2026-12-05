import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { resolveCounty } from '../geo/counties.ts';
import { planSources } from '../sources/registry.ts';
import type { Row, Store } from '../store/db.ts';
import { RecordSink } from '../store/sink.ts';
import { PoliteHttp, RunInfra } from './http.ts';
import { RunLogger, scrub } from './log.ts';
import { computeMatches } from './matching.ts';
import { buildSummary, renderSummaryMd } from './summary.ts';
import { CancelledError, CrawlError, type CountyRef, type DataType, type SkipReason, type SourceDefinition } from './types.ts';

export interface RunOptions {
  sources?: string[];
  dataTypes?: DataType[];
  allowUnreviewed?: boolean;
}

export interface RunEvent {
  id: number;
  type: string;
  runId: string;
  [key: string]: unknown;
}

const LOCK_FILE = () => path.join(config.dataDir, '.run.lock');
const SOFT_STOP: SkipReason[] = ['ROBOTS_DISALLOWED', 'CAPTCHA', 'BLOCKED_BY_SITE', 'AUTH_FAILED', 'MISSING_CREDENTIALS'];
const newRunId = () => `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;

function lockHeldByOther(): number | null {
  try {
    const pid = Number(fs.readFileSync(LOCK_FILE(), 'utf8'));
    if (pid === process.pid) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** Starts, queues and reports runs. Shared by the web server and the CLI. */
export class RunService extends EventEmitter {
  store: Store;
  queue: { runId: string; county: CountyRef; options: RunOptions }[] = [];
  active: string | null = null;
  events = new Map<string, RunEvent[]>();
  eventSeq = 0;

  constructor(store: Store) {
    super();
    this.setMaxListeners(0);
    this.store = store;
    if (!lockHeldByOther()) {
      for (const r of [...store.listRuns({ status: 'running', limit: 1000 }), ...store.listRuns({ status: 'queued', limit: 1000 })]) {
        store.updateRun(r.id, { status: 'interrupted', finished_at: new Date().toISOString() });
      }
    }
  }

  anotherProcessRunning(): boolean {
    return lockHeldByOther() !== null;
  }

  private emitEvent(runId: string, type: string, payload: Record<string, unknown> = {}): void {
    const event: RunEvent = { id: ++this.eventSeq, type, runId, at: new Date().toISOString(), ...payload };
    const list = this.events.get(runId) ?? [];
    list.push(event);
    this.events.set(runId, list);
    this.emit('event', event);
  }

  eventsSince(runId: string, afterId: number): RunEvent[] {
    return (this.events.get(runId) ?? []).filter((e) => e.id > afterId);
  }

  start(state: string, countyInput: string, options: RunOptions = {}): { id: string; status: string } {
    const county = resolveCounty(state, countyInput);
    const runId = newRunId();
    this.store.createRun({
      id: runId, state_code: county.stateCode, state_fips: county.stateFips, county_fips: county.countyFips, county_geoid: county.geoid,
      county_name: county.fullName, options_json: JSON.stringify(options), status: 'queued', started_at: new Date().toISOString(),
      app_version: config.version,
    });
    this.queue.push({ runId, county, options });
    const queuedOnly = this.active !== null;
    void this.pump();
    return { id: runId, status: queuedOnly ? 'queued' : 'running' };
  }

  cancel(runId: string): void {
    this.store.updateRun(runId, { cancel_requested: 1 });
    const inQueue = this.queue.findIndex((q) => q.runId === runId);
    if (inQueue >= 0) {
      this.queue.splice(inQueue, 1);
      this.store.updateRun(runId, { status: 'cancelled', finished_at: new Date().toISOString(), duration_ms: 0 });
      this.emitEvent(runId, 'run:finished', { status: 'cancelled', durationMs: 0 });
    }
  }

  /** Resolves when the given run has finished. */
  waitFor(runId: string): Promise<string> {
    return new Promise((resolve) => {
      const onEvent = (e: RunEvent) => {
        if (e.runId === runId && e.type === 'run:finished') {
          this.off('event', onEvent);
          resolve(e.status as string);
        }
      };
      this.on('event', onEvent);
    });
  }

  private async pump(): Promise<void> {
    if (this.active || !this.queue.length) return;
    const pid = lockHeldByOther();
    if (pid) {
      setTimeout(() => void this.pump(), 5000);
      return;
    }
    const next = this.queue.shift()!;
    this.active = next.runId;
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(LOCK_FILE(), String(process.pid));
    try {
      await this.execute(next.runId, next.county, next.options);
    } catch (err) {
      const message = scrub((err as Error).message);
      this.store.updateRun(next.runId, { status: 'failed', finished_at: new Date().toISOString() });
      this.emitEvent(next.runId, 'run:finished', { status: 'failed', error: message });
    } finally {
      fs.rmSync(LOCK_FILE(), { force: true });
      this.active = null;
      void this.pump();
    }
  }

  private preflightSkip(def: SourceDefinition, options: RunOptions): { code: SkipReason; detail: string; manualUrl?: string } | null {
    if (def.unavailable) return { code: def.unavailable.reasonCode, detail: def.unavailable.detail, manualUrl: def.unavailable.manualUrl };
    if (def.terms.status === 'prohibited') return { code: 'TERMS_PROHIBITED', detail: def.terms.notes, manualUrl: def.homepageUrl };
    if (def.terms.status === 'unreviewed' && !options.allowUnreviewed) {
      return { code: 'TERMS_UNREVIEWED', detail: `Terms not reviewed yet. ${def.terms.notes}`, manualUrl: def.homepageUrl };
    }
    return null;
  }

  private async execute(runId: string, county: CountyRef, options: RunOptions): Promise<void> {
    const runDir = path.join(config.dataDir, 'runs', runId);
    const startedMs = Date.now();
    this.store.updateRun(runId, { status: 'running', started_at: new Date(startedMs).toISOString() });
    this.emitEvent(runId, 'run:status', { status: 'running' });

    const logger = new RunLogger(this.store, runId, runDir, (e) => this.emitEvent(runId, 'log', { ...e }));
    const log = logger.scoped();
    log.info('run.start', `Crawl started for ${county.fullName}, ${county.stateCode} (${county.geoid})`);

    const controller = new AbortController();
    const cancelPoll = setInterval(() => {
      if (this.store.getRun(runId)?.cancel_requested) controller.abort();
    }, 1000);
    const infra = new RunInfra(runId, runDir, this.store, controller.signal, log);

    const planned = planSources(county).filter(({ def }) =>
      (!options.sources?.length || options.sources.includes(def.id)) &&
      (!options.dataTypes?.length || def.dataTypes.some((t) => options.dataTypes!.includes(t))));
    for (const { def, adapter } of planned) {
      this.store.addRunSource({
        run_id: runId, source_id: def.id, source_name: def.name, publisher: def.publisher, homepage_url: def.homepageUrl,
        access: def.access, adapter, status: 'pending',
      });
    }
    log.info('run.plan', `${planned.length} sources planned: ${planned.map((p) => p.def.id).join(', ')}`);
    this.emitEvent(runId, 'source:planned', { sources: planned.map(({ def }) => ({ id: def.id, name: def.name, access: def.access })) });

    const pending = [...planned];
    const worker = async () => {
      for (let item = pending.shift(); item; item = pending.shift()) {
        await this.runSource(item.def, county, options, runId, infra, logger);
      }
    };
    await Promise.all(Array.from({ length: config.sourceConcurrency }, worker));
    clearInterval(cancelPoll);

    let matchCounts: Record<string, number> = { exact_id: 0, likely: 0, possible: 0 };
    const sourceRows = this.store.getRunSources(runId);
    const cancelled = controller.signal.aborted;
    if (!cancelled) {
      matchCounts = computeMatches(this.store, runId);
      log.info('match.done', `Well matches: ${JSON.stringify(matchCounts)}`);
    }

    const ok = sourceRows.filter((s) => s.status === 'completed' || s.status === 'truncated').length;
    const failed = sourceRows.filter((s) => s.status === 'failed').length;
    const status = cancelled ? 'cancelled' : ok === 0 ? 'failed' : failed > 0 ? 'completed_with_errors' : 'completed';
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startedMs;
    log.info('run.end', `Run ${status} in ${Math.round(durationMs / 1000)} s`);

    const run = { ...this.store.getRun(runId)!, status, finished_at: finishedAt, duration_ms: durationMs };
    const summary = buildSummary(run, sourceRows, matchCounts);
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(runDir, 'summary.md'), renderSummaryMd(summary));
    this.store.updateRun(runId, { status, finished_at: finishedAt, duration_ms: durationMs, summary_json: JSON.stringify(summary) });
    this.emitEvent(runId, 'run:finished', { status, durationMs });
  }

  private async runSource(def: SourceDefinition, county: CountyRef, options: RunOptions, runId: string, infra: RunInfra, logger: RunLogger): Promise<void> {
    const log = logger.scoped(def.id);
    const setStatus = (fields: Row) => {
      this.store.updateRunSource(runId, def.id, fields);
      this.emitEvent(runId, 'source:status', { sourceId: def.id, ...fields });
    };
    const skip = (code: SkipReason, detail: string, manualUrl?: string) => {
      const clean = scrub(detail);
      log.warn('source.skip', `Source skipped (${code}): ${clean}`);
      setStatus({ status: 'skipped', reason_code: code, reason_detail: clean, manual_url: manualUrl ?? def.homepageUrl });
    };

    if (infra.signal.aborted) return setStatus({ status: 'cancelled', reason_code: 'CANCELLED' });
    const preflight = this.preflightSkip(def, options);
    if (preflight) return skip(preflight.code, preflight.detail, preflight.manualUrl);

    const http = new PoliteHttp(infra, def, log);
    const sink = new RecordSink(this.store, runId, def.id);
    const started = Date.now();
    let done = 0;
    let total: number | null = null;
    let lastEmit = 0;

    const counters = () => {
      const c = sink.counts();
      return {
        requests: http.counters.requests, pages_visited: http.counters.pagesVisited, cache_hits: http.counters.cacheHits,
        retries: http.counters.retries, robots_blocked: http.counters.robotsBlocked, bytes: http.counters.bytes, ...c,
      };
    };
    const emitProgress = (force = false) => {
      if (!force && Date.now() - lastEmit < 500) return;
      lastEmit = Date.now();
      const c = counters();
      this.store.updateRunSource(runId, def.id, c);
      this.emitEvent(runId, 'source:progress', { sourceId: def.id, done, total, counters: c });
    };
    http.onActivity = emitProgress;
    sink.onRecord = emitProgress;

    try {
      log.info('source.preflight', `Checking robots.txt for ${def.id}`);
      if (def.entryUrl) await http.checkRobots(def.entryUrl(county));
      if (!def.crawl) throw new CrawlError('UNEXPECTED', `${def.id} allows crawling now but has no crawl implementation`);

      log.info('source.start', `Starting ${def.name}`);
      setStatus({ status: 'running', started_at: new Date(started).toISOString() });
      const result = await def.crawl({
        run: { id: runId, startedAt: new Date(started).toISOString() },
        county,
        source: { id: def.id, name: def.name },
        signal: infra.signal,
        http,
        records: sink,
        log,
        exportPersonalInfo: config.exportPersonalInfo,
        progress: {
          phase: (label) => {
            log.info('source.phase', label);
            setStatus({ phase: label });
          },
          total: (n) => { total = n; emitProgress(true); },
          tick: (n = 1) => { done += n; emitProgress(); },
        },
      });
      sink.flush();
      const notes = result?.notes ?? [];
      for (const note of notes) log.info('source.note', note);
      setStatus({ status: 'completed', phase: null, notes_json: JSON.stringify([...notes, ...(def.terms.status === 'restricted' ? [`Terms: ${def.terms.notes}`] : [])]) });
    } catch (err) {
      sink.flush();
      const collected = Object.values(sink.counts()).reduce((a, b) => a + b, 0);
      const message = scrub((err as Error).message);
      if (err instanceof CancelledError) {
        setStatus({ status: 'cancelled', reason_code: 'CANCELLED', phase: null });
      } else if (err instanceof CrawlError && err.reasonCode === 'LIMIT_REACHED') {
        log.warn('limit.reached', message);
        setStatus({ status: 'truncated', reason_code: err.reasonCode, reason_detail: message, phase: null });
      } else if (err instanceof CrawlError && SOFT_STOP.includes(err.reasonCode)) {
        if (collected > 0) {
          log.warn('source.stop', `${err.reasonCode}: ${message}`);
          setStatus({ status: 'truncated', reason_code: err.reasonCode, reason_detail: message, manual_url: def.homepageUrl, phase: null });
        } else {
          skip(err.reasonCode, message);
        }
      } else {
        const code = err instanceof CrawlError ? err.reasonCode : err instanceof SyntaxError ? 'PARSE_ERROR' : 'UNEXPECTED';
        log.error('source.fail', `${code}: ${message}`);
        setStatus({ status: 'failed', reason_code: code, reason_detail: message, manual_url: def.homepageUrl, phase: null });
      }
    } finally {
      const finished = Date.now();
      this.store.updateRunSource(runId, def.id, { ...counters(), records_rejected: sink.rejected, finished_at: new Date(finished).toISOString(), duration_ms: finished - started });
      emitProgress(true);
      log.info('source.end', `${def.id} finished in ${Math.round((finished - started) / 1000)} s`);
    }
  }
}
