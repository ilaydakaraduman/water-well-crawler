import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { resolveCounty } from '../geo/counties.ts';
import { pointInGeometry } from '../geo/pip.ts';
import type { Row, Store } from '../store/db.ts';
import { RecordSink } from '../store/sink.ts';
import type { BrowserEngine } from './browser.ts';
import { BudgetManager, type BudgetTotals } from './budget.ts';
import type { Collector, CollectorContext, HandOff, WorkItem } from './context.ts';
import { localDay, newRunId, runDirFor } from './day.ts';
import { DocumentSink } from './documents.ts';
import { HostPolicy } from './hosts.ts';
import { PoliteHttp, RunInfra } from './http.ts';
import { processLog, RunLogger, scrub } from './log.ts';
import { computeMatches } from './matching.ts';
import { ACCEPTED, COLLECTOR_FOR_KIND, planDiscovered, planNational } from './planner.ts';
import { Coordinator, type ItemOutcome } from './scheduler.ts';
import { buildSummary, renderSummaryMd } from './summary.ts';
import {
  APPROACHES, BudgetExhausted, CrawlError, StoppedError, type Approach, type CountyRef, type DataKind, type ScopedLogger,
} from './types.ts';

export interface RunOptions {
  approaches?: Approach[];
  seedUrls?: string[];
  dataKinds?: DataKind[];
  budget?: Partial<{ durationMs: number; records: number; downloads: number; bytes: number }>;
  downloadDocuments?: boolean;
}

export interface RunEvent {
  id: number;
  type: string;
  runId: string;
  [key: string]: unknown;
}

export interface DiscoveryContext {
  runId: string;
  county: CountyRef;
  store: Store;
  infra: RunInfra;
  hosts: HostPolicy;
  log: ScopedLogger;
  options: RunOptions;
  approaches: Approach[];
  emit: (type: string, payload: Record<string, unknown>) => void;
}
export type DiscoverFn = (ctx: DiscoveryContext) => Promise<void>;

export interface RunServiceOptions {
  collectors: Collector[];
  discover?: DiscoverFn;
  browser?: (infra: RunInfra) => BrowserEngine;
  /** Hosts the tests' local fixture server runs on. Never set in normal runs. */
  extraHosts?: string[];
}

const LOCK_FILE = () => path.join(config.dataDir, '.run.lock');
const SOFT_STOP = new Set(['ROBOTS_DISALLOWED', 'CAPTCHA', 'BLOCKED_BY_SITE', 'LOGIN_REQUIRED', 'HOST_REFUSED', 'NOT_RELEVANT', 'TERMS_PROHIBITED', 'NO_PUBLIC_ACCESS']);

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

/** Starts, queues, stops and resumes runs. Shared by the web server and the CLI. */
export class RunService extends EventEmitter {
  store: Store;
  o: RunServiceOptions;
  collectors: Map<string, Collector>;
  queue: { runId: string; resume: boolean }[] = [];
  active: string | null = null;
  controllers = new Map<string, AbortController>();
  events = new Map<string, RunEvent[]>();
  eventSeq = 0;

  constructor(store: Store, o: RunServiceOptions) {
    super();
    this.setMaxListeners(0);
    this.store = store;
    this.o = o;
    this.collectors = new Map(o.collectors.map((c) => [c.id, c]));
    if (!lockHeldByOther()) {
      const now = new Date().toISOString();
      for (const r of store.runsWithStatus('running', 'stopping', 'queued')) {
        store.updateRun(r.id, { status: r.status === 'queued' ? 'stopped' : 'interrupted' });
        store.closeOpenSessions(r.id, now, 'crashed');
        store.resetRunningItems(r.id);
      }
    }
  }

  anotherProcessRunning(): boolean {
    return lockHeldByOther() !== null;
  }

  emitEvent(runId: string, type: string, payload: Record<string, unknown> = {}): void {
    const event: RunEvent = { id: ++this.eventSeq, type, runId, at: new Date().toISOString(), ...payload };
    const list = this.events.get(runId) ?? [];
    list.push(event);
    if (list.length > 5000) list.splice(0, list.length - 5000);
    this.events.set(runId, list);
    this.emit('event', event);
  }

  eventsSince(runId: string, afterId: number): RunEvent[] {
    return (this.events.get(runId) ?? []).filter((e) => e.id > afterId);
  }

  start(state: string, countyInput: string, options: RunOptions = {}): { id: string; status: string } {
    const county = resolveCounty(state, countyInput);
    const approaches = (options.approaches?.length ? APPROACHES.filter((a) => options.approaches!.includes(a)) : APPROACHES);
    const seedUrls = (options.seedUrls ?? []).map((u) => u.trim()).filter(Boolean);
    for (const u of seedUrls) if (!/^https?:\/\//i.test(u)) throw new Error(`Seed URL must start with http:// or https://: ${u}`);
    const now = new Date();
    const runId = newRunId(now);
    const totals: BudgetTotals = {
      records: options.budget?.records ?? config.budget.records,
      downloads: options.budget?.downloads ?? config.budget.downloads,
      bytes: options.budget?.bytes ?? config.budget.bytes,
      inflight: config.budget.inflight,
    };
    this.store.createRun({
      id: runId, collection_day: localDay(now), timezone: config.timezone, state_code: county.stateCode, state_fips: county.stateFips,
      county_fips: county.countyFips, county_geoid: county.geoid, county_name: county.fullName, status: 'queued',
      options_json: JSON.stringify({ ...options, approaches, seedUrls }), started_at: now.toISOString(), app_version: config.version,
      budget_json: JSON.stringify({ totals, durationMs: options.budget?.durationMs ?? config.budget.durationMs }),
    });
    this.queue.push({ runId, resume: false });
    const queuedOnly = this.active !== null;
    void this.pump();
    return { id: runId, status: queuedOnly ? 'queued' : 'running' };
  }

  stop(runId: string): void {
    const run = this.store.getRun(runId);
    if (!run) return;
    this.store.updateRun(runId, { stop_requested: 1 });
    const inQueue = this.queue.findIndex((q) => q.runId === runId);
    if (inQueue >= 0) {
      this.queue.splice(inQueue, 1);
      this.store.updateRun(runId, { status: 'stopped' });
      this.emitEvent(runId, 'run:finished', { status: 'stopped', durationMs: run.active_ms ?? 0 });
      return;
    }
    if (run.status === 'running') this.store.updateRun(runId, { status: 'stopping' });
    this.controllers.get(runId)?.abort('stop');
  }

  resume(runId: string): { id: string; status: string } {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    if (run.status !== 'stopped' && run.status !== 'interrupted') throw new Error(`Run ${runId} is ${run.status}; only stopped or interrupted runs can be resumed`);
    this.store.updateRun(runId, { stop_requested: 0, status: 'queued' });
    this.queue.push({ runId, resume: true });
    const queuedOnly = this.active !== null;
    void this.pump();
    return { id: runId, status: queuedOnly ? 'queued' : 'running' };
  }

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
    if (lockHeldByOther()) {
      setTimeout(() => void this.pump(), 5000);
      return;
    }
    const next = this.queue.shift()!;
    this.active = next.runId;
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(LOCK_FILE(), String(process.pid));
    try {
      await this.execute(next.runId, next.resume);
    } catch (err) {
      const message = scrub((err as Error).stack ?? (err as Error).message);
      processLog('error', 'run.crash', `${next.runId}: ${message}`);
      this.store.updateRun(next.runId, { status: 'failed', finished_at: new Date().toISOString() });
      this.store.closeOpenSessions(next.runId, new Date().toISOString(), 'crashed');
      this.emitEvent(next.runId, 'run:finished', { status: 'failed', error: message });
    } finally {
      fs.rmSync(LOCK_FILE(), { force: true });
      this.active = null;
      void this.pump();
    }
  }

  private async execute(runId: string, resume: boolean): Promise<void> {
    const store = this.store;
    let run = store.getRun(runId)!;
    const county = resolveCounty(run.state_code, run.county_geoid);
    const options: RunOptions = JSON.parse(run.options_json ?? '{}');
    const approaches = options.approaches ?? APPROACHES;
    const runDir = runDirFor(run.collection_day, runId);
    const budgetInfo = JSON.parse(run.budget_json ?? '{}');
    const sessionStart = Date.now();
    const session = store.openSession(runId, new Date(sessionStart).toISOString());
    store.updateRun(runId, { status: 'running', resume_count: (run.resume_count ?? 0) + (resume ? 1 : 0), stop_requested: 0 });
    this.emitEvent(runId, 'run:status', { status: 'running' });

    const logger = new RunLogger(store, runId, runDir, session, (e) => this.emitEvent(runId, 'log', { ...e }));
    const log = logger.scoped();
    log.info(resume ? 'run.resume' : 'run.start', `${resume ? 'Resumed' : 'Started'} collection for ${county.fullName}, ${county.stateCode} (${county.geoid}), day ${run.collection_day}, approaches ${approaches.join(', ')}`);
    processLog('info', resume ? 'run.resume' : 'run.start', runId);

    const controller = new AbortController();
    this.controllers.set(runId, controller);
    const remainingMs = Math.max(0, (budgetInfo.durationMs ?? config.budget.durationMs) - (run.active_ms ?? 0));
    const deadline = setTimeout(() => controller.abort('deadline'), remainingMs);
    const stopPoll = setInterval(() => {
      if (store.getRun(runId)?.stop_requested) controller.abort('stop');
    }, 1000);

    const hosts = new HostPolicy(this.o.extraHosts);
    for (const d of store.discovered(runId)) {
      if (ACCEPTED(d.terms_decision)) hosts.accept(d.url, d.kind === 'agency_site' || d.kind === 'seed_page' || d.kind === 'document_archive');
    }
    const budget = new BudgetManager(approaches, budgetInfo.totals, store.approachUsage(runId));
    const infra = new RunInfra({ runId, runDir, store, signal: controller.signal, log, hosts, budget });
    if (resume) {
      const n = infra.restoreVisited();
      store.resetRunningItems(runId);
      log.info('run.resume', `Restored ${n} visited URLs; they will not be requested again`);
    }
    const boundaryFile = path.join(config.dataDir, 'cache', 'geo', `${county.geoid}.geojson`);
    const loadBoundary = () => {
      if (county.boundary || !fs.existsSync(boundaryFile)) return;
      try {
        county.boundary = JSON.parse(fs.readFileSync(boundaryFile, 'utf8'));
      } catch {
        // A corrupt cache file only means county assignment falls back to fields.
      }
    };
    loadBoundary();

    const saveBudget = (extra: Record<string, unknown> = {}) => {
      const current = JSON.parse(store.getRun(runId)!.budget_json ?? '{}');
      store.updateRun(runId, { budget_json: JSON.stringify({ ...current, usage: budget.snapshot(), ...extra }) });
    };
    let lastBudgetEmit = 0;
    budget.on('usage', (a: Approach) => {
      if (Date.now() - lastBudgetEmit < 1000) return;
      lastBudgetEmit = Date.now();
      this.emitEvent(runId, 'approach:budget', { approach: a, budget: budget.snapshot() });
    });

    if (!run.discovery_done) {
      try {
        const discoveryController = new AbortController();
        const discoveryTimer = setTimeout(() => discoveryController.abort('discovery cap'), config.discovery.maxMs);
        const discoverySignal = AbortSignal.any([controller.signal, discoveryController.signal]);
        const discoveryInfra = new RunInfra({ runId, runDir, store, signal: discoverySignal, log, hosts, budget });
        discoveryInfra.robots = infra.robots;
        discoveryInfra.queues = infra.queues;
        discoveryInfra.visited = infra.visited;
        await (this.o.discover ?? (async () => {}))({
          runId, county, store, infra: discoveryInfra, hosts, log, options, approaches,
          emit: (type, payload) => this.emitEvent(runId, type, payload),
        }).catch((err) => {
          if (controller.signal.aborted) throw err;
          log.warn('discovery.step', `Discovery ended early: ${scrub((err as Error).message)}`);
        });
        clearTimeout(discoveryTimer);
      } catch (err) {
        if (!(err instanceof StoppedError) && !controller.signal.aborted) throw err;
      }
      if (!controller.signal.aborted) {
        loadBoundary();
        const national = planNational(store, runId, county, [...this.collectors.values()], approaches);
        const found = planDiscovered(store, runId, store.discovered(runId), approaches);
        store.updateRun(runId, { discovery_done: 1 });
        saveBudget({ boundary: county.boundary ? 'ok' : 'unavailable' });
        log.info('plan.workitems', `Planned ${national} national and ${found} discovered work items`);
      }
    }

    const engine = this.o.browser && approaches.includes('browser') ? this.o.browser(infra) : undefined;
    let approachStatus: Record<string, string> = {};
    if (!controller.signal.aborted) {
      const coordinator = new Coordinator({
        runId, store, budget, approaches, maxWorkers: config.budget.inflight, signal: controller.signal, log,
        runItem: (item) => this.runItem(item, { county, run: store.getRun(runId)!, runDir, infra, budget, logger, engine, approaches, hosts }),
        onStatus: (approach, status) => {
          approachStatus[approach] = status;
          this.emitEvent(runId, 'approach:status', { approach, status, budget: budget.snapshot() });
          saveBudget({ approachStatus });
        },
      });
      approachStatus = Object.fromEntries(await coordinator.run());
      // At the duration budget, approaches that still had work ended truncated, not stopped by the user.
      if (String(controller.signal.reason) === 'deadline') {
        for (const [a, s] of Object.entries(approachStatus)) if (s === 'stopped' || s === 'running' || s === 'waiting_budget') approachStatus[a] = 'truncated';
      }
    }
    await engine?.close().catch(() => undefined);
    clearTimeout(deadline);
    clearInterval(stopPoll);
    this.controllers.delete(runId);

    const reason = controller.signal.aborted ? String(controller.signal.reason) : 'finished';
    const stopped = reason === 'stop';
    let matches: { run: Record<string, number>; day: Record<string, number> } = { run: {}, day: {} };
    if (!stopped) {
      matches = {
        run: computeMatches(store, { scope: 'run', runId }),
        day: computeMatches(store, { scope: 'day', day: run.collection_day, geoid: run.county_geoid }),
      };
      log.info('match.done', `Duplicate flags: run ${JSON.stringify(matches.run)}, day ${JSON.stringify(matches.day)}`);
    }
    if (reason === 'deadline') log.warn('limit.reached', 'Run duration budget reached; unfinished work items stay pending');

    const collectors = store.collectors(runId);
    const anyRecords = collectors.some((c) => c.wells + c.water_levels + c.water_quality + c.driller_reports + c.documents > 0);
    const failed = collectors.filter((c) => c.status === 'failed').length;
    const status = stopped ? 'stopped' : !anyRecords && failed > 0 && failed === collectors.filter((c) => c.status !== 'skipped').length
      ? 'failed' : failed > 0 ? 'completed_with_errors' : 'completed';
    const now = new Date();
    run = store.getRun(runId)!;
    const activeMs = (run.active_ms ?? 0) + (now.getTime() - sessionStart);
    saveBudget({ approachStatus });
    store.updateRun(runId, { status, finished_at: stopped ? null : now.toISOString(), active_ms: activeMs });
    store.closeSession(runId, session, now.toISOString(), stopped ? 'stopped' : reason === 'deadline' ? 'deadline' : 'finished');
    log.info(stopped ? 'run.stopped' : 'run.end', `Run ${status} after ${Math.round(activeMs / 1000)} s of active time`);

    const summary = buildSummary(store, runId, matches);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(runDir, 'summary.md'), renderSummaryMd(summary));
    store.updateRun(runId, { summary_json: JSON.stringify(summary) });
    processLog('info', 'run.end', `${runId} ${status}`);
    this.emitEvent(runId, 'run:finished', { status, durationMs: activeMs });
  }

  private async runItem(item: WorkItem, env: {
    county: CountyRef; run: Row; runDir: string; infra: RunInfra; budget: BudgetManager; logger: RunLogger;
    engine?: BrowserEngine; approaches: Approach[]; hosts: HostPolicy;
  }): Promise<ItemOutcome> {
    const { store } = this;
    const { run, infra, budget, logger } = env;
    const collector = this.collectors.get(item.collectorId);
    const sourceName = item.payload.sourceName ?? item.sourceId;
    const scope = { approach: item.approach, collectorId: item.collectorId, sourceId: item.sourceId };
    const log = logger.scoped(scope);
    store.ensureCollector({ run_id: run.id, approach: item.approach, collector_id: item.collectorId, source_id: item.sourceId, source_name: sourceName, publisher: item.payload.publisher });
    const setStatus = (fields: Row) => {
      store.updateCollector(run.id, item.approach, item.collectorId, item.sourceId, fields);
      this.emitEvent(run.id, 'collector:status', { ...scope, sourceName, ...fields });
    };
    if (!collector) {
      store.updateWorkItem(item.id, { status: 'skipped', reason_code: 'UNEXPECTED', reason_detail: `No collector ${item.collectorId}` });
      setStatus({ status: 'skipped', reason_code: 'UNEXPECTED', reason_detail: `No collector ${item.collectorId} in this build` });
      return 'done';
    }

    let lastEmit = 0;
    const emitProgress = () => {
      if (Date.now() - lastEmit < 500) return;
      lastEmit = Date.now();
      const row = store.collectors(run.id).find((c) => c.approach === item.approach && c.collector_id === item.collectorId && c.source_id === item.sourceId);
      this.emitEvent(run.id, 'collector:progress', { ...scope, counters: row });
    };
    const countyCounts: Record<string, number> = {};
    const onCounts = (delta: Record<string, number>) => {
      store.addCollectorCounters(run.id, item.approach, item.collectorId, item.sourceId, delta);
      const records = (delta.wells ?? 0) + (delta.water_levels ?? 0) + (delta.water_quality ?? 0) + (delta.driller_reports ?? 0);
      if (records) budget.add(item.approach, 'records', records);
      emitProgress();
    };
    const http = new PoliteHttp(infra, { lane: item.approach, collectorId: item.collectorId, sourceId: item.sourceId }, log);
    http.onCounts = onCounts;
    const discovered = item.discoveredSourceId ? store.getDiscovered(run.id, item.discoveredSourceId) : undefined;
    const sink = new RecordSink({
      store, run: { id: run.id, collection_day: run.collection_day, state_code: run.state_code, county_geoid: run.county_geoid },
      approach: item.approach, collectorId: item.collectorId, source: { id: item.sourceId, name: sourceName, publisher: item.payload.publisher },
      discoveredSourceId: item.discoveredSourceId, owner: http.owner,
      inCounty: (lat, lon) => (env.county.boundary ? pointInGeometry(lon, lat, env.county.boundary) : undefined),
      recordsLeft: () => budget.left(item.approach, 'records'),
      onCounts, exportPersonalInfo: config.exportPersonalInfo,
    });
    const documents = new DocumentSink({ store, sink, runId: run.id, runDir: env.runDir, approach: item.approach, sourceId: item.sourceId, owner: http.owner, budget, onCounts });

    const ctx: CollectorContext = {
      run: { id: run.id, collectionDay: run.collection_day, startedAt: run.started_at },
      county: env.county,
      approach: item.approach,
      collector: { id: collector.id, name: collector.name },
      source: { id: item.sourceId, name: sourceName, publisher: item.payload.publisher },
      signal: infra.signal,
      http,
      browser: env.engine?.access({ collectorId: item.collectorId, sourceId: item.sourceId, owner: http.owner, log, documents, http }),
      records: sink,
      documents,
      discovered: discovered ? { ...discovered, evidence: JSON.parse(discovered.evidence_json ?? '{}') } : undefined,
      handOff: (approach: Approach, collectorId: string, h: HandOff) => {
        if (!env.approaches.includes(approach)) {
          log.debug('workitem.handoff', `Not handed to ${approach}: approach not selected for this run`);
          return;
        }
        if (h.discovered) {
          store.saveDiscovered(run.id, h.discovered);
          if (!ACCEPTED(h.discovered.termsDecision)) return;
          const kind = COLLECTOR_FOR_KIND[h.discovered.kind];
          env.hosts.accept(h.discovered.url, kind?.approach === 'browser');
        }
        const id = store.addWorkItem(run.id, {
          approach, collector_id: collectorId, key: h.key, payload: h.payload, source_id: h.sourceId,
          discovered_source_id: h.discovered?.id, handed_off_by: item.id,
        });
        if (id) {
          log.info('workitem.handoff', `Handed ${h.key} to ${approach}/${collectorId}`);
          this.emitEvent(run.id, 'workitem:added', { approach, collectorId, key: h.key, handedOffBy: item.id });
        }
      },
      checkpoint: (cursor) => store.updateWorkItem(item.id, { cursor_json: JSON.stringify(cursor) }),
      geo: { inCounty: (lat, lon) => (env.county.boundary ? pointInGeometry(lon, lat, env.county.boundary) : undefined) },
      progress: {
        phase: (label) => {
          log.info('collector.phase', label);
          setStatus({ phase: label });
        },
        total: () => emitProgress(),
        tick: () => emitProgress(),
      },
      log,
    };

    const started = Date.now();
    setStatus({ status: 'running', started_at: new Date(started).toISOString() });
    log.info('workitem.start', `${collector.name}: ${item.key}`);
    let outcome: ItemOutcome = 'done';
    try {
      const result = await collector.run(item, ctx);
      sink.flush();
      const notes = result?.notes ?? [];
      for (const note of notes) log.info('collector.note', note);
      store.updateWorkItem(item.id, { status: 'done', finished_at: new Date().toISOString() });
      setStatus({ status: 'completed', phase: null, notes_json: JSON.stringify(notes) });
    } catch (err) {
      try {
        sink.flush();
      } catch (flushErr) {
        if (!(flushErr instanceof BudgetExhausted)) throw flushErr;
      }
      const message = scrub((err as Error).message);
      if (err instanceof BudgetExhausted) {
        outcome = 'budget';
        store.updateWorkItem(item.id, { status: 'pending' });
        setStatus({ status: 'waiting_budget', phase: null });
      } else if (err instanceof StoppedError || infra.signal.aborted) {
        outcome = 'stopped';
        store.updateWorkItem(item.id, { status: 'pending' });
        setStatus({ status: 'stopped', phase: null });
      } else if (err instanceof CrawlError && err.reasonCode === 'LIMIT_REACHED') {
        log.warn('limit.reached', message);
        store.updateWorkItem(item.id, { status: 'truncated', reason_code: err.reasonCode, reason_detail: message });
        setStatus({ status: 'truncated', reason_code: err.reasonCode, reason_detail: message, phase: null });
      } else if (err instanceof CrawlError && SOFT_STOP.has(err.reasonCode)) {
        log.warn('collector.skip', `Skipped (${err.reasonCode}): ${message}`);
        store.updateWorkItem(item.id, { status: 'skipped', reason_code: err.reasonCode, reason_detail: message });
        setStatus({ status: 'skipped', reason_code: err.reasonCode, reason_detail: message, manual_url: err.manualUrl ?? item.payload.url ?? null, phase: null });
      } else {
        const code = err instanceof CrawlError ? err.reasonCode : err instanceof SyntaxError ? 'PARSE_ERROR' : 'UNEXPECTED';
        log.error('collector.fail', `${code}: ${message}`);
        if (code === 'UNEXPECTED') log.debug('collector.stack', String((err as Error).stack ?? '').split('\n').slice(0, 8).join(' | '));
        store.updateWorkItem(item.id, { status: 'failed', reason_code: code, reason_detail: message });
        setStatus({ status: 'failed', reason_code: code, reason_detail: message, manual_url: item.payload.url ?? null, phase: null });
      }
    } finally {
      const assignments = store.db.prepare(`SELECT county_assignment_method AS m, COUNT(*) AS n FROM (
          SELECT county_assignment_method FROM wells WHERE run_id=? AND source_id=? AND acquisition_method=?
          UNION ALL SELECT county_assignment_method FROM water_levels WHERE run_id=? AND source_id=? AND acquisition_method=?
          UNION ALL SELECT county_assignment_method FROM water_quality WHERE run_id=? AND source_id=? AND acquisition_method=?
          UNION ALL SELECT county_assignment_method FROM driller_reports WHERE run_id=? AND source_id=? AND acquisition_method=?
          UNION ALL SELECT county_assignment_method FROM documents WHERE run_id=? AND source_id=? AND acquisition_method=?) GROUP BY m`)
        .all(...Array(5).fill([run.id, item.sourceId, item.approach]).flat()) as Row[];
      for (const a of assignments) countyCounts[a.m] = a.n;
      const prior = store.collectors(run.id).find((c) => c.approach === item.approach && c.collector_id === item.collectorId && c.source_id === item.sourceId);
      store.updateCollector(run.id, item.approach, item.collectorId, item.sourceId, {
        finished_at: new Date().toISOString(), duration_ms: (prior?.duration_ms ?? 0) + (Date.now() - started),
        county_assignment_json: JSON.stringify(countyCounts),
      });
      lastEmit = 0;
      emitProgress();
    }
    return outcome;
  }
}
