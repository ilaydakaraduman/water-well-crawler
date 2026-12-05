import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { config } from '../src/config.ts';
import { BudgetManager } from '../src/core/budget.ts';
import type { Collector } from '../src/core/context.ts';
import { HostPolicy, isGovernmentHost, registeredDomain } from '../src/core/hosts.ts';
import { HostQueue } from '../src/core/http.ts';
import { RunService } from '../src/core/runner.ts';
import { Store } from '../src/store/db.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wellcrawl-runner-'));
config.dataDir = dir;
config.defaultIntervalMs = 5;
config.jitterMs = 0;
const store = new Store(path.join(dir, 'test.db'));
const hits = new Map<string, number>();
let base = '';
let host = '';
const server = http.createServer((req, res) => {
  const url = req.url ?? '/';
  hits.set(url, (hits.get(url) ?? 0) + 1);
  if (url === '/robots.txt') return res.end('User-agent: *\nDisallow: /private\n');
  const delay = url.startsWith('/slow/') ? 60 : 0;
  setTimeout(() => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ path: url, rows: Array.from({ length: 5 }, (_, i) => ({ id: `${url}-${i}` })) }));
  }, delay);
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  host = `127.0.0.1:${port}`;
  base = `http://${host}`;
});
after(() => {
  server.close();
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const county = { method: 'api_county_filter' as const, detail: 'test' };
const prov = (meta: any, i: number) => ({ meta, rawLocator: `#${i}`, fieldSources: { source_record_id: 'id' }, county });

function service(collectors: Collector[]): RunService {
  return new RunService(store, { collectors, extraHosts: [host] });
}

test('budget shares are equal and leftovers go to approaches still working', () => {
  const b = new BudgetManager(['api', 'browser', 'download'], { records: 300, downloads: 30, bytes: 3000, inflight: 6 });
  assert.equal(b.left('api', 'records'), 100);
  assert.equal(b.slots('api'), 2);
  b.add('download', 'records', 40);
  b.finish('download');
  assert.equal(b.left('api', 'records'), 130);
  assert.equal(b.left('browser', 'records'), 130);
  assert.equal(b.slots('api'), 3);
  assert.equal(b.snapshot().api.received.records, 30);
});

test('a shared host serves lanes round-robin', async () => {
  const q = new HostQueue(0);
  const order: string[] = [];
  const ctrl = new AbortController();
  const job = (lane: 'api' | 'download') => q.run(lane, async () => void order.push(lane), ctrl.signal);
  await Promise.all([job('api'), job('api'), job('api'), job('download'), job('download')]);
  assert.deepEqual(order.slice(0, 4), ['api', 'download', 'api', 'download']);
});

test('host policy accepts nationwide and discovered hosts only', () => {
  const p = new HostPolicy();
  assert.equal(p.allows('https://waterservices.usgs.gov/nwis/site/'), true);
  assert.equal(p.allows('https://www.usgs.gov/apps/ngwmn/x'), true);
  assert.equal(p.allows('https://www.usgs.gov/other'), false);
  assert.equal(p.allows('https://county.example.gov/'), false);
  p.accept('https://www.county.example.gov/wells', true);
  assert.equal(p.allows('https://gis.example.gov/a'), true);
  assert.equal(registeredDomain('www.co.wake.nc.us'), 'co.wake.nc.us');
  assert.equal(isGovernmentHost('maps.wake.gov'), true);
  assert.equal(isGovernmentHost('ncwater.org'), false);
});

test('approaches run side by side, a shared URL is fetched once, and records carry the approach', async () => {
  const fetchShared = (id: string, approach: 'api' | 'download'): Collector => ({
    id, approach, name: id, dataKinds: ['wells'],
    plan: () => [{ key: `${id} shared`, sourceId: id, payload: { sourceName: id } }],
    async run(_item, ctx) {
      const { data, meta } = await ctx.http.getJson<{ rows: { id: string }[] }>(`${base}/shared.json`);
      data.rows.forEach((r, i) => ctx.records.well({ source_record_id: r.id }, prov(meta, i)));
    },
  });
  const svc = service([fetchShared('t.api', 'api'), fetchShared('t.dl', 'download')]);
  const { id } = svc.start('NC', 'Mecklenburg', { approaches: ['api', 'download'] });
  assert.equal(await svc.waitFor(id), 'completed');
  assert.equal(hits.get('/shared.json'), 1);
  assert.equal(store.countRecords('wells', { run_id: id }), 5);
  const run = store.getRun(id)!;
  assert.match(store.runDir(run).replace(/\\/g, '/'), new RegExp(`/runs/${run.collection_day}/${id}$`));
  assert.ok(fs.existsSync(path.join(store.runDir(run), 'summary.json')));
  const skipped = store.collectors(id).reduce((n, c) => n + c.cache_skipped, 0);
  assert.equal(skipped, 5);
});

test('robots.txt disallow ends a work item as skipped, not failed', async () => {
  const c: Collector = {
    id: 't.robots', approach: 'api', name: 'robots', dataKinds: ['wells'],
    plan: () => [{ key: 'private', sourceId: 't.robots', payload: { sourceName: 'robots' } }],
    async run(_i, ctx) {
      await ctx.http.getText(`${base}/private/data.json`);
    },
  };
  const svc = service([c]);
  const { id } = svc.start('NC', 'Wake', { approaches: ['api'] });
  await svc.waitFor(id);
  const row = store.collectors(id)[0];
  assert.equal(row.status, 'skipped');
  assert.equal(row.reason_code, 'ROBOTS_DISALLOWED');
  assert.equal(hits.get('/private/data.json'), undefined);
});

test('an approach that runs out waits for leftovers, then is truncated at the run total', async () => {
  const greedy: Collector = {
    id: 't.greedy', approach: 'api', name: 'greedy', dataKinds: ['wells'],
    plan: () => [{ key: 'greedy', sourceId: 't.greedy', payload: { sourceName: 'greedy' } }],
    async run(_i, ctx) {
      for (let p = 0; p < 20; p++) {
        const { data, meta } = await ctx.http.getJson<{ rows: { id: string }[] }>(`${base}/greedy/${p}.json`);
        data.rows.forEach((r, i) => ctx.records.well({ source_record_id: r.id }, prov(meta, i)));
      }
    },
  };
  const idle: Collector = { id: 't.idle', approach: 'download', name: 'idle', dataKinds: ['wells'], plan: () => [{ key: 'idle', sourceId: 't.idle', payload: { sourceName: 'idle' } }], async run() {} };
  const svc = service([greedy, idle]);
  const { id } = svc.start('NC', 'Mecklenburg', { approaches: ['api', 'download'], budget: { records: 30 } });
  await svc.waitFor(id);
  assert.equal(store.countRecords('wells', { run_id: id }), 30);
  const budget = JSON.parse(store.getRun(id)!.budget_json);
  assert.equal(budget.approachStatus.api, 'truncated');
  assert.equal(budget.approachStatus.download, 'done');
  assert.equal(budget.usage.api.received.records, 15);
});

test('stop and resume continue from the checkpoint without requesting finished URLs again', async () => {
  const slow: Collector = {
    id: 't.slow', approach: 'api', name: 'slow', dataKinds: ['wells'],
    plan: () => [{ key: 'slow', sourceId: 't.slow', payload: { sourceName: 'slow' } }],
    async run(item, ctx) {
      for (let p = item.cursor?.next ?? 0; p < 12; p++) {
        const { data, meta } = await ctx.http.getJson<{ rows: { id: string }[] }>(`${base}/slow/${p}.json`);
        data.rows.forEach((r, i) => ctx.records.well({ source_record_id: r.id }, prov(meta, i)));
        ctx.checkpoint({ next: p + 1 });
      }
    },
  };
  const svc = service([slow]);
  const { id } = svc.start('NC', 'Mecklenburg', { approaches: ['api'] });
  const finished = svc.waitFor(id);
  while ((hits.get('/slow/3.json') ?? 0) === 0) await new Promise((r) => setTimeout(r, 20));
  svc.stop(id);
  assert.equal(await finished, 'stopped');
  assert.equal(store.getRun(id)!.status, 'stopped');
  svc.resume(id);
  assert.equal(await svc.waitFor(id), 'completed');
  const slowHits = [...hits].filter(([k]) => k.startsWith('/slow/'));
  assert.equal(slowHits.length, 12);
  assert.ok(slowHits.reduce((n, [, v]) => n + v, 0) <= 13, 'at most the request in flight at the stop is repeated');
  assert.equal(store.countRecords('wells', { run_id: id }), 60);
  assert.equal(store.sessions(id).length, 2);
});
