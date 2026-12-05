import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { config } from '../src/config.ts';
import { RunService } from '../src/core/runner.ts';
import { Store } from '../src/store/db.ts';
import { RecordSink } from '../src/store/sink.ts';
import { createApp } from '../src/web/server.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wellcrawl-api-'));
config.dataDir = dir;
const store = new Store(path.join(dir, 'test.db'));
let server: http.Server;
let port = 0;

function seedRun(id: string, day: string, approach: 'api' | 'browser' | 'download', wells: number) {
  store.createRun({ id, collection_day: day, timezone: 'UTC', state_code: 'NC', state_fips: '37', county_fips: '119', county_geoid: '37119', county_name: 'Mecklenburg County',
    options_json: JSON.stringify({ approaches: [approach] }), status: 'completed', started_at: `${day}T12:00:00Z`, app_version: 'test', budget_json: '{}' });
  const sink = new RecordSink({
    store, run: { id, collection_day: day, state_code: 'NC', county_geoid: '37119' }, approach, collectorId: 'test', source: { id: `src-${approach}`, name: 'Test source' },
    owner: 'o', inCounty: () => true, recordsLeft: () => Infinity, onCounts: () => {}, exportPersonalInfo: false,
  });
  const meta = { url: 'https://example.gov/x', requestedAt: `${day}T12:00:00Z`, status: 200, rawRef: 'raw/x.json', sha256: 'x', fromRunCache: false, owner: 'o', via: 'http' as const };
  for (let i = 0; i < wells; i++) sink.well({ source_record_id: `${approach}-${i}`, name: i === 0 ? 'Nitrate test well' : `Well ${i}` }, { meta, rawLocator: `#${i}`, fieldSources: { source_record_id: 'ID' }, county: { method: 'api_county_filter', detail: 'test' } });
  sink.flush();
  const runDir = store.runDir(store.getRun(id)!);
  fs.mkdirSync(path.join(runDir, 'documents'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'documents', 'gw1.pdf'), '%PDF-1.4 test');
  sink.document({ url: 'https://example.gov/gw1.pdf', sha256: `sha-${id}`, path: 'documents/gw1.pdf', kind: 'driller_report', content_type: 'application/pdf', may_contain_personal_info: 1, title: 'GW-1' },
    { meta, rawLocator: 'file', fieldSources: {}, county: { method: 'archive_metadata', detail: 'test' } });
}

function get(p: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}
const json = async (p: string) => JSON.parse((await get(p)).body);

before(async () => {
  seedRun('20261203100000-aaaaaaaa', '2026-12-03', 'api', 3);
  seedRun('20261204100000-bbbbbbbb', '2026-12-04', 'browser', 2);
  seedRun('20261204110000-cccccccc', '2026-12-04', 'download', 4);
  port = await new Promise<number>((r) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => r(p));
    });
  });
  server = createApp(store, new RunService(store, { collectors: [] }), port).listen(port, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
});
after(() => {
  server.close();
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('days are listed newest first with county groups and counts per approach', async () => {
  const { items } = await json('/api/data/v1/days?state=NC&county=Mecklenburg');
  assert.deepEqual(items.map((d: any) => d.day), ['2026-12-04', '2026-12-03']);
  assert.equal(items[0].runs, 2);
  assert.equal(items[0].groups[0].county_geoid, '37119');
  assert.equal(items[0].counts.wells, 6);
  assert.equal(items[0].counts.browser, 3); // 2 wells + 1 document
  assert.equal(items[0].counts.download, 5);
});

test('one day lists its runs, totals and approach × kind counts', async () => {
  const d = await json('/api/data/v1/days/2026-12-04');
  assert.equal(d.groups[0].runs.length, 2);
  assert.equal(d.groups[0].by_approach.download.wells, 4);
  assert.equal((await get('/api/data/v1/days/2026-12-01')).status, 404);
});

test('records come in the paging envelope with provenance', async () => {
  const r = await json('/api/data/v1/days/2026-12-04/records?kind=wells&limit=4&sort=source_record_id&order=asc');
  assert.equal(r.total, 6);
  assert.equal(r.items.length, 4);
  assert.equal(r.next_offset, 4);
  const w = r.items[0];
  assert.equal(w.collection_day, '2026-12-04');
  assert.ok(['browser', 'download'].includes(w.acquisition_method));
  assert.equal(w.county_assignment.method, 'api_county_filter');
  assert.deepEqual(w.field_sources, { source_record_id: 'ID' });
  const across = await json('/api/data/v1/records?from=2026-12-03&to=2026-12-04&acquisition_method=api&q=nitrate');
  assert.equal(across.total, 1);
  assert.equal(across.items[0].kind, 'wells');
});

test('CSV carries paging headers', async () => {
  const r = await get('/api/data/v1/records?kind=wells&format=csv&limit=5');
  assert.equal(r.status, 200);
  assert.match(String(r.headers['content-type']), /text\/csv/);
  assert.equal(r.headers['x-total-count'], '9');
  assert.equal(r.headers['x-next-offset'], '5');
  assert.match(r.body.split('\n')[0], /kind,id,run_id,collection_day/);
});

test('bad filters, writes and foreign Host headers are refused', async () => {
  const bad = await get('/api/data/v1/records?dya=2026-12-04');
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.body).error.param, 'dya');
  assert.equal((await get('/api/data/v1/records?day=12/04/2026')).status, 400);
  assert.equal((await get('/api/data/v1/records', {}, 'POST')).status, 405);
  assert.equal((await get('/api/data/v1/records', {}, 'DELETE')).status, 405);
  assert.equal((await get('/api/data/v1/meta', { host: 'evil.example.com' })).status, 421);
});

test('documents are served inline with the personal-data header; record detail links them', async () => {
  const files = await json('/api/data/v1/files?day=2026-12-04&doc_kind=driller_report');
  assert.equal(files.total, 2);
  const f = await get(files.items[0].content);
  assert.equal(f.status, 200);
  assert.equal(f.headers['x-may-contain-personal-info'], 'true');
  assert.match(String(f.headers['content-disposition']), /^inline/);
  const detail = await json(`/api/data/v1/records/documents/${files.items[0].id}`);
  assert.equal(detail.raw.url, files.items[0].content);
  assert.equal((await get('/api/data/v1/files/999999/content')).status, 404);
  assert.equal((await get('/api/data/v1/files/..%2F..%2Fetc/content')).status, 404);
});

test('runs are listed by day with status filters', async () => {
  const r = await json('/api/data/v1/runs?day=2026-12-04&status=completed');
  assert.equal(r.total, 2);
  const one = await json('/api/data/v1/runs/20261203100000-aaaaaaaa');
  assert.equal(one.run.collection_day, '2026-12-03');
});
