#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { config } from '../config.ts';
import { RunService, type RunEvent } from '../core/runner.ts';
import { formatDuration } from '../core/summary.ts';
import type { DataType } from '../core/types.ts';
import { exportCsvZip, exportFileName, exportJson } from '../export/exporter.ts';
import { listCounties, listStates, resolveCounty } from '../geo/counties.ts';
import { hasAdapter, planSources } from '../sources/registry.ts';
import { Store } from '../store/db.ts';
import { startServer } from '../web/server.ts';

const EXIT = { completed: 0, completed_with_errors: 2, failed: 3, cancelled: 4, usage: 64, locked: 75 };
const USAGE = `wellcrawl <command>
  states
  counties <state>
  sources --state NC --county Mecklenburg
  crawl --state NC --county Mecklenburg [--sources a,b] [--types inventory,water_level] [--allow-unreviewed] [--json]
  runs [--state NC] [--status failed] [--limit 20]
  runs show <runId>
  runs log <runId> [--level warn] [--source id]
  runs cancel <runId>
  runs delete <runId>
  export <runId> --format csv|json [--source id] [--types wells,water_levels] [--out dir]
  serve [--port 3000]`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    state: { type: 'string' }, county: { type: 'string' }, sources: { type: 'string' }, types: { type: 'string' },
    'allow-unreviewed': { type: 'boolean' }, json: { type: 'boolean' }, status: { type: 'string' }, limit: { type: 'string' },
    level: { type: 'string' }, source: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' }, port: { type: 'string' },
  },
});

function usage(message?: string): never {
  if (message) console.error(message);
  console.error(USAGE);
  process.exit(EXIT.usage);
}

const [command, sub, arg] = positionals;

function printSources(store: Store, runId: string): void {
  console.table(store.getRunSources(runId).map((s) => ({
    source: s.source_id, status: s.status, pages: s.pages_visited, wells: s.wells, levels: s.water_levels, quality: s.water_quality,
    time: formatDuration(s.duration_ms ?? 0), reason: s.reason_code ?? '',
  })));
}

async function crawl(store: Store, service: RunService): Promise<void> {
  if (!opt.state || !opt.county) usage('crawl needs --state and --county');
  if (service.anotherProcessRunning()) {
    console.error('Another crawl is running on this machine.');
    process.exit(EXIT.locked);
  }
  const { id } = service.start(opt.state, opt.county, {
    sources: opt.sources?.split(','), dataTypes: opt.types?.split(',') as DataType[] | undefined, allowUnreviewed: opt['allow-unreviewed'],
  });
  console.error(`Run ${id}`);
  const onSignal = () => service.cancel(id);
  process.once('SIGINT', onSignal);
  service.on('event', (e: RunEvent) => {
    if (opt.json) return console.log(JSON.stringify(e));
    if (e.type === 'source:status' && e.status) console.error(`  ${e.sourceId}: ${e.status}${e.reason_code ? ` (${e.reason_code})` : ''}`);
    if (e.type === 'source:status' && e.phase) console.error(`  ${e.sourceId}: ${e.phase}`);
  });
  const status = await service.waitFor(id);
  if (!opt.json) {
    printSources(store, id);
    console.error(`Status: ${status}. Summary: ${path.join(config.dataDir, 'runs', id, 'summary.md')}`);
  }
  process.exit(EXIT[status as keyof typeof EXIT] ?? EXIT.failed);
}

async function exportRun(store: Store, runId: string | undefined): Promise<void> {
  if (!runId || !store.getRun(runId)) usage(`Unknown run: ${runId ?? ''}`);
  const format = opt.format ?? 'json';
  if (format !== 'csv' && format !== 'json') usage('--format must be csv or json');
  const dir = path.resolve(opt.out ?? path.join(config.dataDir, 'runs', runId, 'exports'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, exportFileName(store, runId, format === 'csv' ? 'zip' : 'json', opt.source));
  const out = fs.createWriteStream(file);
  await (format === 'csv' ? exportCsvZip : exportJson)(store, runId, out, { source: opt.source, types: opt.types?.split(',') });
  console.log(file);
}

async function main(): Promise<void> {
  if (!command) usage();
  if (command === 'states') {
    for (const s of listStates()) console.log(`${s.code}  ${s.name}${hasAdapter(s.code) ? '' : ' (national sources only)'}`);
    return;
  }
  if (command === 'counties') {
    if (!sub) usage('counties needs a state');
    for (const c of listCounties(sub)) console.log(`${c.geoid}  ${c.name}`);
    return;
  }
  if (command === 'sources') {
    if (!opt.state || !opt.county) usage('sources needs --state and --county');
    console.table(planSources(resolveCounty(opt.state, opt.county)).map(({ def }) => ({
      id: def.id, access: def.access, terms: def.terms.status, available: def.unavailable ? def.unavailable.reasonCode : 'yes',
    })));
    return;
  }

  const store = new Store();
  if (command === 'serve') {
    startServer(store, new RunService(store), opt.port ? Number(opt.port) : config.port);
    return;
  }
  if (command === 'export') return exportRun(store, sub);
  if (command === 'crawl') return crawl(store, new RunService(store));
  if (command === 'runs') {
    if (!sub) {
      console.table(store.listRuns({ state: opt.state, status: opt.status, limit: Number(opt.limit ?? 20) }).map((r) => ({
        id: r.id, county: r.county_name, state: r.state_code, status: r.status, started: r.started_at,
        time: formatDuration(r.duration_ms ?? 0), ok: r.sources_ok, skipped: r.sources_skipped, failed: r.sources_failed, records: r.total_records,
      })));
      return;
    }
    if (!arg || !store.getRun(arg)) usage(`Unknown run: ${arg ?? ''}`);
    if (sub === 'show') {
      const run = store.getRun(arg)!;
      console.log(`${run.county_name}, ${run.state_code}: ${run.status}`);
      return printSources(store, arg);
    }
    if (sub === 'log') {
      for (const e of store.getLog(arg, { level: opt.level, source: opt.source, limit: 100000 })) {
        console.log(`${e.time} ${String(e.level).toUpperCase().padEnd(5)} ${e.source_id ?? '-'} ${e.msg}`);
      }
      return;
    }
    if (sub === 'cancel') {
      store.updateRun(arg, { cancel_requested: 1 });
      return;
    }
    if (sub === 'delete') {
      store.deleteRun(arg);
      return;
    }
  }
  usage(`Unknown command: ${positionals.join(' ')}`);
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
