#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createService } from '../app.ts';
import { config } from '../config.ts';
import type { RunEvent } from '../core/runner.ts';
import { formatDuration } from '../core/summary.ts';
import { APPROACHES, type Approach } from '../core/types.ts';
import { isDay } from '../core/day.ts';
import { listCounties, listStates } from '../geo/counties.ts';
import { Store } from '../store/db.ts';

const EXIT = { completed: 0, completed_with_errors: 2, failed: 3, stopped: 4, usage: 64, locked: 75 } as Record<string, number>;
const USAGE = `wellcrawl <command>
  states
  counties <state>
  crawl --state NC --county Mecklenburg [--approaches api,browser,download] [--seed URL ...]
        [--minutes 90] [--records N] [--downloads N] [--json]
  stop <runId>                 ask a running crawl (in any process) to stop
  resume <runId> [--json]      continue a stopped or interrupted run
  runs [--day YYYY-MM-DD] [--limit 20]
  runs show <runId>`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    state: { type: 'string' }, county: { type: 'string' }, approaches: { type: 'string' }, seed: { type: 'string', multiple: true },
    minutes: { type: 'string' }, records: { type: 'string' }, downloads: { type: 'string' }, json: { type: 'boolean' },
    day: { type: 'string' }, limit: { type: 'string' }, port: { type: 'string' },
  },
});

function usage(message?: string): never {
  if (message) console.error(message);
  console.error(USAGE);
  process.exit(EXIT.usage);
}

const intOpt = (v: string | undefined, name: string) => {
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
  const onSignal = () => {
    console.error('\nStopping… (the run can be resumed with: npm run cli -- resume ' + runId + ')');
    service.stop(runId);
  };
  process.on('SIGINT', onSignal);
  service.on('event', (e: RunEvent) => {
    if (e.runId !== runId) return;
    if (opt.json) return void console.log(JSON.stringify(e));
    if (e.type === 'log' && e.level !== 'debug') console.log(`${new Date(String(e.time)).toLocaleTimeString('en-GB', { hour12: false })} ${String(e.level).padEnd(5)} ${e.approach ? `[${e.approach}] ` : ''}${e.msg}`);
    if (e.type === 'approach:status') console.log(`== ${e.approach} approach: ${e.status}`);
  });
  const status = await service.waitFor(runId);
  const run = store.getRun(runId)!;
  if (!opt.json) {
    printCollectors(store, runId);
    console.log(`Run ${runId} ${status}. Output: ${store.runDir(run)}`);
  }
  process.exit(EXIT[status] ?? 1);
}

async function main(): Promise<void> {
  const [command, sub, arg] = positionals;
  if (command === 'states') return void console.table(listStates());
  if (command === 'counties') {
    if (!sub) usage('counties needs a state');
    return void console.table(listCounties(sub));
  }

  const store = new Store();
  if (command === 'crawl' || command === 'resume') {
    const service = createService(store);
    if (service.anotherProcessRunning()) {
      console.error('Another crawl is running on this machine (data/.run.lock).');
      process.exit(EXIT.locked);
    }
    if (command === 'resume') {
      if (!sub) usage('resume needs a run ID');
      service.resume(sub);
      return follow(store, service, sub);
    }
    if (!opt.state || !opt.county) usage('crawl needs --state and --county');
    const approaches = opt.approaches?.split(',').map((a) => a.trim()) as Approach[] | undefined;
    for (const a of approaches ?? []) if (!APPROACHES.includes(a)) usage(`Unknown approach ${a}; use ${APPROACHES.join(', ')}`);
    const minutes = intOpt(opt.minutes, 'minutes');
    const { id } = service.start(opt.state, opt.county, {
      approaches, seedUrls: opt.seed,
      budget: { durationMs: minutes ? minutes * 60_000 : undefined, records: intOpt(opt.records, 'records'), downloads: intOpt(opt.downloads, 'downloads') },
    });
    if (!opt.json) console.log(`Run ${id} started (day ${store.getRun(id)!.collection_day}, time zone ${config.timezone}).`);
    return follow(store, service, id);
  }

  if (command === 'stop') {
    if (!sub) usage('stop needs a run ID');
    const run = store.getRun(sub);
    if (!run) usage(`Unknown run ${sub}`);
    store.updateRun(sub, { stop_requested: 1 });
    console.log(run.status === 'running' ? `Stop requested for ${sub}; it stops within a few seconds.` : `Run ${sub} is ${run.status}.`);
    return;
  }

  if (command === 'runs') {
    if (sub === 'show') {
      if (!arg) usage('runs show needs a run ID');
      const run = store.getRun(arg);
      if (!run) usage(`Unknown run ${arg}`);
      console.log(`${run.id}  ${run.county_name}, ${run.state_code}  day ${run.collection_day}  ${run.status}  active ${formatDuration(run.active_ms ?? 0)}`);
      console.log(`Folder: ${store.runDir(run)}`);
      printCollectors(store, arg);
      return;
    }
    if (opt.day && !isDay(opt.day)) usage('--day must be YYYY-MM-DD');
    const rows = store.db.prepare(`SELECT id, collection_day, state_code, county_name, status, active_ms FROM runs
      ${opt.day ? 'WHERE collection_day = ?' : ''} ORDER BY collection_day DESC, id DESC LIMIT ?`)
      .all(...(opt.day ? [opt.day] : []), Number(opt.limit ?? 20)) as Record<string, any>[];
    let day = '';
    for (const r of rows) {
      if (r.collection_day !== day) console.log(`\n${(day = r.collection_day)}`);
      console.log(`  ${r.id}  ${r.county_name}, ${r.state_code}  ${r.status}  ${formatDuration(r.active_ms ?? 0)}`);
    }
    return;
  }
  usage(command ? `Unknown command ${command}` : undefined);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
