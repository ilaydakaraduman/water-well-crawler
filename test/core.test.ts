import assert from 'node:assert/strict';
import { test } from 'node:test';
import { robotsParser } from '../src/core/robots.ts';
import { normalizeUrl, redactUrl } from '../src/core/url.ts';
import { resolveCounty } from '../src/geo/counties.ts';
import { isoDate, normalizeId, parseRdb } from '../src/collectors/shared/parse.ts';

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

test('the real Wikidata rules block search and SPARQL', () => {
  const robots = robotsParser('https://query.wikidata.org/robots.txt', 'User-agent: *\nDisallow: /sparql\nDisallow: /bigdata\n');
  assert.equal(robots.isAllowed('https://query.wikidata.org/sparql?query=x', 'WaterWellCrawler'), false);
});

test('parseRdb skips comments and the format line', () => {
  const rows = parseRdb('# c\nsite_no\tname\n15s\t50s\n123\tWell A\n');
  assert.deepEqual(rows, [{ site_no: '123', name: 'Well A' }]);
});

test('normalizeId makes publisher ID styles comparable without collapsing short IDs', () => {
  assert.equal(normalizeId('Q  66C1'), normalizeId('ABCD:Q66C1'));
  assert.equal(normalizeId('USGS-351730080524203'), '351730080524203');
  assert.notEqual(normalizeId('MW-1'), normalizeId('PZ-1'));
});

test('isoDate converts compact dates and ArcGIS epochs', () => {
  assert.equal(isoDate('19870612'), '1987-06-12');
  assert.equal(isoDate(Date.UTC(2001, 2, 4)), '2001-03-04');
  assert.equal(isoDate('1987'), '1987');
});

test('resolveCounty accepts name, full name, FIPS and GEOID', () => {
  for (const input of ['Mecklenburg', 'mecklenburg county', '119', '37119']) {
    assert.equal(resolveCounty('NC', input).geoid, '37119');
  }
  assert.throws(() => resolveCounty('NC', 'Nowhere'));
});

test('wide quality rows without a sample date field are emitted, not crashed on', async () => {
  const { buildSchema, emitRow } = await import('../src/collectors/shared/records.ts');
  const f = (name: string, type = 'esriFieldTypeDouble') => ({ name, type });
  const schema = buildSchema('Private well sampling results', [f('WELL_ID', 'esriFieldTypeString'), f('ARSENIC'), f('NITRATE'), f('LEAD'), f('URANIUM'), f('CHLORIDE')], 'OBJECTID');
  assert.equal(schema.classification.wideAnalytes.length, 5);
  const got: Record<string, unknown>[] = [];
  const ctx = { records: { well: (r: any) => got.push({ well: r.source_record_id }), waterQuality: (r: any) => got.push({ q: r.characteristic, sampled: r.sampled_at }) } } as any;
  const n = emitRow(ctx, schema, { WELL_ID: 'W1', ARSENIC: 1.2, NITRATE: 3, LEAD: null, URANIUM: '', CHLORIDE: 9 }, { meta: {} as any, rawLocator: 'r1', fallbackId: 'oid:1', county: { method: 'api_county_filter', detail: 't' } });
  assert.equal(n, 4);
  assert.deepEqual(got[1], { q: 'ARSENIC', sampled: undefined });
});

test('row-number fallback IDs never count as shared identifiers', async () => {
  const { isRowNumber } = await import('../src/core/matching.ts');
  for (const id of ['OBJECTID:110', 'FID: 7', 'Wells.csv:row 5', 'page table 1 row 3']) assert.ok(isRowNumber(id), id);
  for (const id of ['383532080512401', 'GW-1 1234', 'Q  66C1', 'USGS-353456080501501']) assert.ok(!isRowNumber(id), id);
});
