import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { robotsParser } from '../src/core/robots.ts';
import { PoliteHttp, RunInfra } from '../src/core/http.ts';
import { computeMatches } from '../src/core/matching.ts';
import { HttpError, RobotsDisallowedError, type SourceDefinition } from '../src/core/types.ts';
import { normalizeUrl, redactUrl } from '../src/core/url.ts';
import { resolveCounty } from '../src/geo/counties.ts';
import { normalizeId, parseRdb } from '../src/sources/shared/parse.ts';
import { Store } from '../src/store/db.ts';

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

test('normalizeUrl sorts params and strips fragments, tracking and credentials', () => {
  const a = normalizeUrl('https://Example.com:443/p?b=2&a=1&utm_source=x&api_key=SECRET#frag');
  assert.equal(a, 'https://example.com/p?a=1&b=2');
  assert.equal(normalizeUrl(a), a);
});

test('redactUrl hides credential parameters', () => {
  assert.ok(!redactUrl('https://x.org/p?token=SECRET').includes('SECRET'));
});

test('the real USGS robots rule blocks data paths but not the docs', () => {
  const rules = 'User-agent: *\nDisallow: /ogcapi/*/collections/*/items*\nDisallow: /samples-data/*\nAllow: /samples-data/docs*\n';
  const robots = robotsParser('https://api.waterdata.usgs.gov/robots.txt', rules);
  assert.equal(robots.isAllowed('https://api.waterdata.usgs.gov/ogcapi/v0/collections/daily/items?f=json', 'WaterWellCrawler'), false);
  assert.equal(robots.isAllowed('https://api.waterdata.usgs.gov/docs/ogcapi', 'WaterWellCrawler'), true);
});

test('parseRdb skips comments and the format line', () => {
  const rows = parseRdb('# c\nsite_no\tname\n15s\t50s\n123\tWell A\n');
  assert.deepEqual(rows, [{ site_no: '123', name: 'Well A' }]);
});

test('normalizeId makes publisher ID styles comparable', () => {
  assert.equal(normalizeId('Q  66C1'), normalizeId('NCDWR:Q66C1'));
  assert.equal(normalizeId('USGS-351730080524203'), '351730080524203');
});

test('resolveCounty accepts name, full name, FIPS and GEOID', () => {
  for (const input of ['Mecklenburg', 'mecklenburg county', '119', '37119']) {
    assert.equal(resolveCounty('NC', input).geoid, '37119');
  }
  assert.throws(() => resolveCounty('NC', 'Nowhere'));
});

let server: http.Server;
let origin: string;
let hits: Record<string, number>;
let dir: string;
let store: Store;

before(async () => {
  hits = {};
  server = http.createServer((req, res) => {
    const url = req.url!.split('?')[0];
    hits[url] = (hits[url] ?? 0) + 1;
    if (url === '/robots.txt') return void res.end('User-agent: *\nDisallow: /private\n');
    if (url === '/flaky' && hits[url] === 1) {
      res.statusCode = 500;
      return void res.end('oops');
    }
    if (url === '/blocked') {
      res.statusCode = 403;
      return void res.end('<h1>403 ERROR</h1> Request blocked.');
    }
    if (url === '/missing') {
      res.statusCode = 404;
      return void res.end('gone');
    }
    if (url === '/moved') {
      res.statusCode = 301;
      res.setHeader('location', '/ok');
      return void res.end();
    }
    res.setHeader('content-type', 'text/plain');
    res.end(`body of ${url}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wellcrawl-'));
  store = new Store(path.join(dir, 'test.db'));
});

after(() => {
  server.close();
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function client(runId: string) {
  const def: SourceDefinition = {
    id: 'test.source', name: 'Test', publisher: 'T', jurisdiction: 'national', homepageUrl: origin, dataTypes: ['inventory'], access: 'api',
    hosts: [new URL(origin).host], rateLimit: { minIntervalMs: 1 }, terms: { status: 'allowed', notes: '' },
  };
  return new PoliteHttp(new RunInfra(runId, path.join(dir, runId), store, new AbortController().signal, silentLog), def, silentLog);
}

test('the same URL is fetched only once, whatever its parameter order', async () => {
  const c = client('r1');
  const first = await c.getText(`${origin}/page?a=1&b=2`);
  const second = await c.getText(`${origin}/page?b=2&a=1`);
  assert.equal(hits['/page'], 1);
  assert.equal(second.text, first.text);
  assert.equal(second.meta.fromRunCache, true);
  assert.equal(c.counters.cacheHits, 1);
});

test('robots.txt is fetched once per origin and blocks disallowed paths without a request', async () => {
  const c = client('r2');
  const before = hits['/robots.txt'] ?? 0;
  await assert.rejects(c.getText(`${origin}/private/x`), (e: Error) =>
    e instanceof RobotsDisallowedError && e.message.includes(`${origin}/robots.txt disallows this URL`));
  await c.getText(`${origin}/public`);
  assert.equal(hits['/private/x'], undefined);
  assert.equal(hits['/robots.txt'], before + 1);
});

test('a 500 is retried and then succeeds', async () => {
  const c = client('r3');
  const { text } = await c.getText(`${origin}/flaky`);
  assert.equal(text, 'body of /flaky');
  assert.equal(c.counters.retries, 1);
});

test('a CDN block is not retried and a 404 raises HttpError', async () => {
  const c = client('r4');
  await assert.rejects(c.getText(`${origin}/blocked`), (e: Error & { reasonCode?: string }) => e.reasonCode === 'BLOCKED_BY_SITE');
  assert.equal(hits['/blocked'], 1);
  await assert.rejects(c.getText(`${origin}/missing`), HttpError);
});

test('redirects go through the same gates', async () => {
  const c = client('r5');
  const { text, meta } = await c.getText(`${origin}/moved`);
  assert.equal(text, 'body of /ok');
  assert.ok(meta.url.endsWith('/ok'));
});

test('hosts outside the source list are refused', async () => {
  const c = client('r6');
  await assert.rejects(c.getText('https://example.com/'), /not on the host list/);
});

test('matching links shared IDs across sources only', () => {
  const insert = (source: string, id: string, alt: string[], lat: number) => store.insertMany('wells', [{
    run_id: 'm1', source_id: source, source_url: 'u', retrieved_at: 't', source_record_id: id, alt_ids_json: JSON.stringify(alt), latitude: lat, longitude: -80,
  }]);
  insert('a', 'NCDWR:Q66C1', [], 35);
  insert('b', 'Q66C1', [], 36);
  insert('b', 'OTHER', [], 37);
  const counts = computeMatches(store, 'm1');
  assert.equal(counts.exact_id, 1);
  assert.equal(counts.likely, 0);
});
