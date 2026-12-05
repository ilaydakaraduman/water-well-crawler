#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createService } from '../app.ts';
import { COLLECTORS } from '../collectors/registry.ts';
import { config } from '../config.ts';
import type { RunEvent } from '../core/runner.ts';
import { formatDuration } from '../core/summary.ts';
import { APPROACHES, type Approach, type DataKind } from '../core/types.ts';
import { listDays, parseFilters, type Filters } from '../data/query.ts';
import { exportCsvZip, exportJson, exportName } from '../export/exporter.ts';
import { listCounties, listStates } from '../geo/counties.ts';
import { Store } from '../store/db.ts';
import { startServer } from '../web/server.ts';

const EXIT: Record<string, number> = { completed: 0, completed_with_errors: 2, failed: 3, stopped: 4, usage: 64, locked: 75 };
const USAGE = `wellcrawl <command>
  states | counties <state> | collectors
  crawl --state <ST> --county <name> [--approaches api,browser,download] [--seed URL]... [--seeds-file f]
        [--max-minutes 90] [--max-records N] [--max-downloads N] [--json]
  runs [--day YYYY-MM-DD] [--from D --to D] [--state ST] [--county C] [--status S] [--limit 50]
  runs show <runId> | runs log <runId> [--level warn] [--approach api] | runs stop <runId>
  runs resume <runId> [--json] | runs delete <runId>
  stop <runId> | resume <runId>          (short forms)
  days [--state ST --county C] [--from D --to D]
  export (--run <id> | --day D --state ST --county C | --from D --to D --state ST --county C)
         --format csv|json [--approach a,b] [--source id] [--types wells,...] [--out dir] [--with-documents]
  serve [--port 3000]`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    state: { type: 'string' }, county: { type: 'string' }, approaches: { type: 'string' }, approach: { type: 'string' },
    seed: { type: 'string', multiple: true }, 'seeds-file': { type: 'string' },
    'max-minutes': { type: 'string' }, 'max-records': { type: 'string' }, 'max-downloads': { type: 'string' },
    minutes: { type: 'string' }, records: { type: 'string' }, downloads: { type: 'string' }, types: { type: 'string' },
    json: { type: 'boolean' }, day: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, status: { type: 'string' },
    limit: { type: 'string' }, level: { type: 'string' }, run: { type: 'string' }, format: { type: 'string' }, source: { type: 'string' },
    out: { type: 'string' }, 'with-documents': { type: 'boolean' }, port: { type: 'string' },
  },
});

function usage(message?: string): never {
  if (message) console.error(message);
  console.error(USAGE);
  process.exit(EXIT.usage);
}

const positive = (v: string | undefined, name: string) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) usage(`--${name} must be a positive number`);
  return n;
};

function printCollectors(store: Store, runId: string): void {
  console.table(store.collectors(runId).map((c) => ({
    approach: c.approach, collector: c.collector_id, source: String(c.source_name ?? c.source_id).slice(0, 40), status: c.status,
    pages: c.pages_visited, wells: c.wells, levels: c.water_levels, quality: c.water_quality, reports: c.driller_reports, docs: c.documents,
    time: formatDuration(c.duration_ms ?? 0), reason: c.reason_code ?? '',
  })));
}

async function follow(store: Store, service: ReturnType<typeof createService>, runId: string): Promise<never> {
  process.on('SIGINT', () => {
    console.error(`\nStopping… resume later with: npm run cli -- resume ${runId}`);
    service.stop(runId);
  });
  service.on('event', (e: RunEvent) => {
    if (e.runId !== runId) return;
    if (opt.json) return void console.log(JSON.stringify(e));
    if (e.type === 'log' && e.level !== 'debug') console.log(`${new Date(String(e.time)).toLocaleTimeString('en-GB', { hour12: false })} ${String(e.level).padEnd(5)} ${e.approach ? `[${e.approach}] ` : ''}${e.msg}`);
    if (e.type === 'approach:status') console.log(`== ${e.approach} approach: ${e.status}`);
  });
  const status = await service.waitFor(runId);
  if (!opt.json) {
    printCollectors(store, runId);
    console.log(`Run ${runId} ${status}. Output: ${store.runDir(store.getRun(runId)!)}`);
  }
  process.exit(EXIT[status] ?? 1);
}

function filtersFromOptions(): Filters {
  const q: Record<string, string> = {};
  if (opt.run) q.run = opt.run;
  for (const k of ['day', 'from', 'to', 'state', 'county', 'source'] as const) if (opt[k]) q[k] = opt[k]!;
  if (opt.approach) q.acquisition_method = opt.approach;
  return { ...parseFilters(q), limit: 50_000 };
}

async function main(): Promise<void> {
  const [command, sub, arg] = positionals;
  if (command === 'states') return void console.table(listStates());
  if (command === 'counties') return sub ? void console.table(listCounties(sub)) : usage('counties needs a state');
  if (command === 'collectors') return void console.table(COLLECTORS.map((c) => ({ approach: c.approach, id: c.id, name: c.name, nationwide: !!c.plan, kinds: c.dataKinds.join(',') })));

  const store = new Store();
  const runCommand = command === 'runs' && ['stop', 'resume', 'delete', 'show', 'log'].includes(sub) ? sub : command;
  const runId = command === 'runs' ? arg : sub;

  if (command === 'serve') {
    const service = createService(store);
    const port = positive(opt.port, 'port') ?? config.port;
    await startServer(store, service, port);
    console.log(`Web interface: http://127.0.0.1:${port}/   Data API: http://127.0.0.1:${port}/api/data/v1/meta`);
    return;
  }

  if (command === 'crawl' || runCommand === 'resume') {
    const service = createService(store);
    if (service.anotherProcessRunning()) {
      console.error('Another crawl is running on this machine (data/.run.lock).');
      process.exit(EXIT.locked);
    }
    if (runCommand === 'resume') {
      if (!runId) usage('resume needs a run ID');
      service.resume(runId);
      return follow(store, service, runId);
    }
    if (!opt.state || !opt.county) usage('crawl needs --state and --county');
    const approaches = (opt.approaches?.split(',').map((a) => a.trim()) ?? undefined) as Approach[] | undefined;
    for (const a of approaches ?? []) if (!APPROACHES.includes(a)) usage(`Unknown approach ${a}; use ${APPROACHES.join(', ')}`);
    const seeds = [...(opt.seed ?? []), ...(opt['seeds-file'] ? fs.readFileSync(opt['seeds-file'], 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#')) : [])];
    const minutes = positive(opt['max-minutes'] ?? opt.minutes, 'max-minutes');
    const { id } = service.start(opt.state, opt.county, {
      approaches, seedUrls: seeds, dataKinds: opt.types?.split(',') as DataKind[] | undefined,
      budget: { durationMs: minutes ? minutes * 60_000 : undefined, records: positive(opt['max-records'] ?? opt.records, 'max-records'), downloads: positive(opt['max-downloads'] ?? opt.downloads, 'max-downloads') },
    });
    if (!opt.json) console.log(`Run ${id} started (collection day ${store.getRun(id)!.collection_day}, time zone ${config.timezone}).`);
    return follow(store, service, id);
  }

  if (runCommand === 'stop') {
    if (!runId) usage('stop needs a run ID');
    const run = store.getRun(runId) ?? usage(`Unknown run ${runId}`);
    store.updateRun(runId, { stop_requested: 1 });
    console.log(run.status === 'running' ? `Stop requested for ${runId}; it stops within a few seconds.` : `Run ${runId} is ${run.status}.`);
    return;
  }
  if (runCommand === 'delete') {
    const run = (runId && store.getRun(runId)) || usage(`Unknown run ${runId}`);
    if (['running', 'stopping', 'queued'].includes(run.status)) usage('Stop the run before deleting it');
    store.deleteRun(runId!);
    console.log(`Deleted run ${runId}.`);
    return;
  }
  if (runCommand === 'show') {
    const run = (runId && store.getRun(runId)) || usage(`Unknown run ${runId}`);
    console.log(`${run.id}  ${run.county_name}, ${run.state_code}  day ${run.collection_day}  ${run.status}  active ${formatDuration(run.active_ms ?? 0)}`);
    console.log(`Folder: ${store.runDir(run)}`);
    printCollectors(store, run.id);
    return;
  }
  if (runCommand === 'log') {
    if (!runId || !store.getRun(runId)) usage(`Unknown run ${runId}`);
    for (const e of store.getLog(runId, { level: opt.level, approach: opt.approach, limit: 100_000 })) {
      console.log(`${e.time} ${String(e.level).padEnd(5)} ${e.approach ? `[${e.approach}] ` : ''}${e.msg}`);
    }
    return;
  }
  if (command === 'runs') {
    const q: Record<string, string> = {};
    for (const k of ['day', 'from', 'to', 'state', 'county'] as const) if (opt[k]) q[k] = opt[k]!;
    const f = parseFilters(q);
    const where: string[] = [];
    const args: string[] = [];
    if (f.day) { where.push('collection_day = ?'); args.push(f.day); }
    if (f.from) { where.push('collection_day >= ?'); args.push(f.from); }
    if (f.to) { where.push('collection_day <= ?'); args.push(f.to); }
    if (f.state) { where.push('state_code = ?'); args.push(f.state); }
    if (f.geoid) { where.push('county_geoid = ?'); args.push(f.geoid); }
    if (opt.status) { where.push('status = ?'); args.push(opt.status); }
    const rows = store.db.prepare(`SELECT id, collection_day, state_code, county_name, status, active_ms FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY collection_day DESC, id DESC LIMIT ?`).all(...args, Number(opt.limit ?? 50)) as Record<string, any>[];
    let day = '';
    for (const r of rows) {
      if (r.collection_day !== day) console.log(`\n${(day = r.collection_day)}`);
      console.log(`  ${r.id}  ${r.county_name}, ${r.state_code}  ${r.status}  ${formatDuration(r.active_ms ?? 0)}`);
    }
    return;
  }
  if (command === 'days') {
    const q: Record<string, string> = {};
    for (const k of ['from', 'to', 'state', 'county'] as const) if (opt[k]) q[k] = opt[k]!;
    for (const d of listDays(store, parseFilters(q))) {
      console.log(`\n${d.day}  ${d.runs} run(s)`);
      for (const g of d.groups) {
        console.log(`  ${g.county}, ${g.state} (${g.county_geoid})  runs ${g.runs}  wells ${g.counts.wells ?? 0}  levels ${g.counts.water_levels ?? 0}  quality ${g.counts.water_quality ?? 0}  reports ${g.counts.driller_reports ?? 0}  docs ${g.counts.documents ?? 0}  | api ${g.counts.api ?? 0} · browser ${g.counts.browser ?? 0} · download ${g.counts.download ?? 0}`);
      }
    }
    return;
  }
  if (command === 'export') {
    if (!opt.run && !opt.day && !opt.from) usage('export needs --run, --day or --from/--to');
    const format = opt.format ?? 'csv';
    if (format !== 'csv' && format !== 'json') usage('--format must be csv or json');
    const filters = filtersFromOptions();
    const label = opt.run ? `run-${opt.run}` : `${opt.day ?? `${opt.from}_${opt.to}`}-${opt.state ?? ''}-${opt.county ?? ''}`;
    const outDir = opt.out ?? path.join(config.dataDir, 'exports');
    fs.mkdirSync(outDir, { recursive: true });
    const kinds = opt.types?.split(',') ?? [undefined];
    for (const kind of kinds) {
      const f = { ...filters, kind: kind as Filters['kind'] };
      const file = path.join(outDir, exportName(`${label}${kind ? `-${kind}` : ''}`, format === 'csv' ? 'zip' : 'json'));
      if (format === 'json') fs.writeFileSync(file, JSON.stringify(exportJson(store, { filters: f, label }), null, 2));
      else await exportCsvZip(store, fs.createWriteStream(file), { filters: f, label, withDocuments: opt['with-documents'] });
      console.log(`Wrote ${file}`);
    }
    return;
  }
  usage(command ? `Unknown command ${command}` : undefined);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
