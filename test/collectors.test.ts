import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { createBrowserEngine } from '../src/collectors/browser/engine.ts';
import { COLLECTORS } from '../src/collectors/registry.ts';
import { parseXlsx, sniff } from '../src/collectors/shared/tabular.ts';
import { config } from '../src/config.ts';
import { RunService, type DiscoverFn } from '../src/core/runner.ts';
import { Store } from '../src/store/db.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wellcrawl-collectors-'));
config.dataDir = dir;
config.defaultIntervalMs = 5;
config.jitterMs = 0;
const store = new Store(path.join(dir, 'test.db'));
let base = '';
let host = '';

const WELLS = [
  { OBJECTID: 1, WELL_ID: 'W-1001', TOTAL_DEPTH: 210, COUNTY: 'Wake', OWNER_NAME: 'Jane Doe', x: -78.6, y: 35.8 },
  { OBJECTID: 2, WELL_ID: 'W-1002', TOTAL_DEPTH: 150, COUNTY: 'Wake', OWNER_NAME: 'John Roe', x: -78.7, y: 35.9 },
  { OBJECTID: 3, WELL_ID: 'W-1003', TOTAL_DEPTH: 95, COUNTY: 'WAKE', OWNER_NAME: 'A. Smith', x: -78.5, y: 35.7 },
  { OBJECTID: 4, WELL_ID: 'W-2001', TOTAL_DEPTH: 300, COUNTY: 'Johnston', OWNER_NAME: 'B. Jones', x: -78.3, y: 35.5 },
];
const html = (body: string, head = '') => `<!doctype html><html><head><title>Fixture</title>${head}</head><body>${body}</body></html>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url ?? '/', base);
  const send = (body: string | Buffer, type = 'text/html', extra: Record<string, string> = {}) => {
    res.writeHead(200, { 'content-type': type, ...extra });
    res.end(body);
  };
  const p = u.pathname;
  if (p === '/robots.txt') return send('User-agent: *\nAllow: /\n', 'text/plain');
  if (p === '/arcgis/rest/services/Wells/FeatureServer') return send(JSON.stringify({ layers: [{ id: 0, name: 'Private Wells' }], tables: [] }), 'application/json');
  if (p === '/arcgis/rest/services/Wells/FeatureServer/0') {
    return send(JSON.stringify({
      id: 0, name: 'Private Wells', geometryType: 'esriGeometryPoint', objectIdField: 'OBJECTID', maxRecordCount: 2, capabilities: 'Query',
      advancedQueryCapabilities: { supportsPagination: true },
      fields: ['OBJECTID', 'WELL_ID', 'TOTAL_DEPTH', 'COUNTY', 'OWNER_NAME'].map((name) => ({ name, type: name === 'TOTAL_DEPTH' ? 'esriFieldTypeDouble' : name === 'OBJECTID' ? 'esriFieldTypeOID' : 'esriFieldTypeString' })),
    }), 'application/json');
  }
  if (p === '/arcgis/rest/services/Wells/FeatureServer/0/query') {
    const where = u.searchParams.get('where') ?? '';
    const rows = WELLS.filter((w) => !/COUNTY IN/.test(where) || where.includes(`'${w.COUNTY}'`));
    if (u.searchParams.get('returnCountOnly')) return send(JSON.stringify({ count: rows.length }), 'application/json');
    const offset = Number(u.searchParams.get('resultOffset') ?? 0);
    const n = Number(u.searchParams.get('resultRecordCount') ?? 1000);
    const page = rows.slice(offset, offset + n);
    return send(JSON.stringify({ features: page.map(({ x, y, ...attributes }) => ({ attributes, geometry: { x, y } })), exceededTransferLimit: offset + n < rows.length }), 'application/json');
  }
  if (p === '/site/') {
    return send(html(`<h1>Environmental Health</h1><a href="/site/private-wells">Private well program</a> <a href="/site/terms">Terms of use</a>
      <a href="/files/wells.csv">Well inventory (CSV)</a> <a href="${base}/arcgis/rest/services/Wells/FeatureServer">Well map service</a>
      <a href="/WebLink/Browse.aspx?id=1&dbid=0">Well records archive</a> <a href="/site/news">News</a>`));
  }
  if (p === '/site/terms') return send(html('<p>Information is provided as is.</p>'));
  if (p === '/site/private-wells') {
    return send(html(`<table><caption>Permitted wells</caption><tr><th>Well ID</th><th>Well Depth</th><th>Driller</th></tr>
      <tr><td>P-1</td><td>120</td><td>Acme Drilling</td></tr><tr><td>P-2</td><td>180</td><td>Deep Wells Inc</td></tr></table>
      <script>fetch('/site/levels.json').then(r => r.json()).then(d => { document.body.dataset.loaded = d.length; });</script>`));
  }
  if (p === '/site/levels.json') return send(JSON.stringify([{ well_id: 'P-1', measurement_date: '2024-05-01', depth_to_water: 22.5 }, { well_id: 'P-2', measurement_date: '2024-05-01', depth_to_water: 31 }]), 'application/json');
  if (p === '/files/wells.csv') return send('Well_ID,County,Total_Depth,Latitude,Longitude\nC-1,Wake,140,35.8,-78.6\nC-2,Johnston,90,35.5,-78.3\nC-3,Wake,60,35.9,-78.7\n', 'text/csv');
  if (p === '/WebLink/Browse.aspx' && u.searchParams.get('id') === '1') {
    return send(html('<table><tr><td><a href="/WebLink/Browse.aspx?id=2&dbid=0">Wake County</a></td></tr><tr><td><a href="/WebLink/Browse.aspx?id=3&dbid=0">Budget</a></td></tr></table><footer>Laserfiche WebLink</footer>', '<meta name="generator" content="Laserfiche WebLink 10">'));
  }
  if (p === '/WebLink/Browse.aspx' && u.searchParams.get('id') === '2') {
    return send(html('<table><tr><td><a href="/WebLink/DocView.aspx?id=10&dbid=0">GW-1 Well Construction Record 4471</a></td><td>2019-03-02</td></tr></table>', '<meta name="generator" content="Laserfiche WebLink 10">'));
  }
  if (p === '/WebLink/Search.aspx') return send(html('<p>No results</p>', '<meta name="generator" content="Laserfiche WebLink 10">'));
  if (p === '/WebLink/ElectronicFile.aspx') return send(Buffer.from('%PDF-1.4\n% fixture GW-1\n%%EOF\n'), 'application/pdf', { 'content-disposition': 'attachment; filename="GW1-4471.pdf"' });
  res.writeHead(404);
  res.end('not found');
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  base = `http://${host}`;
});
after(() => {
  server.close();
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the XLSX reader returns the first sheet with shared strings and numbers', () => {
  const xlsx = Buffer.from(zipSync({
    'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Wells" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/sharedStrings.xml': strToU8('<sst><si><t>Well ID</t></si><si><t>Depth</t></si><si><t>X-1</t></si></sst>'),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>88.5</v></c></row></sheetData></worksheet>'),
  }));
  assert.equal(sniff(xlsx), 'xlsx');
  const t = parseXlsx(xlsx, 'wells.xlsx');
  assert.deepEqual(t.rows, [{ 'Well ID': 'X-1', Depth: 88.5 }]);
});

test('discovered sources are collected by all three approaches with provenance', { timeout: 120_000 }, async () => {
  const discover: DiscoverFn = async (ctx) => {
    const sources = [
      { id: 'arcgis_service:fixture', kind: 'arcgis_service' as const, url: `${base}/arcgis/rest/services/Wells/FeatureServer`, approach: 'api' as const },
      { id: 'agency_site:fixture', kind: 'agency_site' as const, url: `${base}/site/`, approach: 'browser' as const },
    ];
    for (const s of sources) {
      ctx.store.saveDiscovered(ctx.runId, { ...s, host, title: s.kind, discoveredBy: 'seed', evidence: { level: 'county' }, termsDecision: 'auto_gov_no_terms_found', score: 1 });
      ctx.hosts.accept(s.url, s.kind === 'agency_site');
    }
  };
  const svc = new RunService(store, { collectors: COLLECTORS.filter((c) => !c.plan), discover, browser: createBrowserEngine, extraHosts: [host] });
  const { id } = svc.start('NC', 'Wake', {});
  const status = await svc.waitFor(id);
  const byCollector = Object.fromEntries(store.collectors(id).map((c) => [`${c.collector_id} ${c.source_id}`, c]));
  assert.equal(status, 'completed', JSON.stringify(store.collectors(id).map((c) => [c.collector_id, c.status, c.reason_detail])));

  const api = store.db.prepare("SELECT * FROM wells WHERE run_id=? AND acquisition_method='api' ORDER BY source_record_id").all(id) as Record<string, any>[];
  assert.deepEqual(api.map((w) => w.source_record_id), ['W-1001', 'W-1002', 'W-1003']);
  assert.equal(api[0].county_assignment_method, 'record_county_field');
  assert.equal(api[0].well_depth_ft, 210);
  assert.equal(JSON.parse(api[0].field_sources_json).well_depth_ft, 'TOTAL_DEPTH');
  assert.ok(!api[0].extra_json?.includes('Jane Doe'), 'owner name removed');

  const browserWells = store.db.prepare("SELECT * FROM wells WHERE run_id=? AND acquisition_method='browser'").all(id) as Record<string, any>[];
  assert.deepEqual(browserWells.map((w) => w.source_record_id).sort(), ['P-1', 'P-2']);
  assert.equal(browserWells[0].county_assignment_method, 'publisher_jurisdiction');
  assert.equal(store.countRecords('water_levels', { run_id: id, acquisition_method: 'browser' }), 2, 'levels from captured JSON');

  const files = store.db.prepare("SELECT source_record_id FROM wells WHERE run_id=? AND acquisition_method='download' ORDER BY 1").all(id) as Record<string, any>[];
  assert.deepEqual(files.map((w) => w.source_record_id), ['C-1', 'C-3']);

  const docs = store.db.prepare('SELECT * FROM documents WHERE run_id=?').all(id) as Record<string, any>[];
  const pdf = docs.find((d) => d.kind === 'driller_report')!;
  assert.ok(pdf, JSON.stringify(Object.keys(byCollector)));
  assert.equal(pdf.acquisition_method, 'browser');
  assert.equal(pdf.county_assignment_method, 'archive_metadata');
  assert.equal(pdf.may_contain_personal_info, 1);
  assert.ok(fs.existsSync(path.join(store.runDir(store.getRun(id)!), pdf.path)));
  assert.equal(store.countRecords('driller_reports', { run_id: id }), 1);
  assert.ok(docs.some((d) => d.kind === 'data_file' && d.acquisition_method === 'download'), 'CSV stored as a data file');
});
