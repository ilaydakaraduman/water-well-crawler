import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { classify, isPersonalField, mapFields } from '../src/collectors/shared/vocab.ts';
import { localDay, newRunId } from '../src/core/day.ts';
import { BudgetExhausted, type FetchMeta, type Geometry, type RecordProvenance } from '../src/core/types.ts';
import { bboxOf, pointInGeometry } from '../src/geo/pip.ts';
import { Store } from '../src/store/db.ts';
import { RecordSink, type SinkScope } from '../src/store/sink.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wellcrawl-store-'));
const store = new Store(path.join(dir, 'test.db'));
after(() => {
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// A square county with a square hole, in lon/lat.
const square: Geometry = {
  type: 'Polygon',
  coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]], [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]]],
};

const meta = (rawRef: string, extra: Partial<FetchMeta> = {}): FetchMeta => ({
  url: `https://gis.example.gov/${rawRef}`, requestedAt: '2026-12-04T12:00:00Z', status: 200, rawRef, sha256: rawRef,
  fromRunCache: false, owner: 'c1|s1', via: 'http', ...extra,
});
const prov = (rawRef: string, method: RecordProvenance['county']['method'] = 'point_in_polygon', extra: Partial<FetchMeta> = {}): RecordProvenance => ({
  meta: meta(rawRef, extra), fieldSources: { well_depth_ft: 'Total_Depth' }, county: { method, detail: 'test' },
});

function sink(overrides: Partial<SinkScope> = {}) {
  const counts: Record<string, number> = {};
  const s = new RecordSink({
    store, run: { id: 'r1', collection_day: '2026-12-04', state_code: 'XX', county_geoid: '99001' }, approach: 'api',
    collectorId: 'c1', source: { id: 's1', name: 'Test layer' }, owner: 'c1|s1',
    inCounty: (lat, lon) => pointInGeometry(lon, lat, square), recordsLeft: () => Infinity,
    onCounts: (d) => { for (const [k, v] of Object.entries(d)) counts[k] = (counts[k] ?? 0) + v; },
    exportPersonalInfo: false, ...overrides,
  });
  return { s, counts };
}

test('localDay and run IDs use the local time zone', () => {
  const lateEvening = new Date('2026-12-05T03:30:00Z'); // 22:30 on Dec 4 in New York
  assert.equal(localDay(lateEvening, 'America/New_York'), '2026-12-04');
  assert.equal(localDay(lateEvening, 'UTC'), '2026-12-05');
  assert.match(newRunId(lateEvening, 'America/New_York'), /^20261204223000-[0-9a-f]{8}$/);
});

test('point in polygon honours holes, and bboxOf covers the outline', () => {
  assert.equal(pointInGeometry(2, 2, square), true);
  assert.equal(pointInGeometry(5, 5, square), false);
  assert.equal(pointInGeometry(11, 2, square), false);
  assert.deepEqual(bboxOf(square), [0, 0, 10, 10]);
});

test('the sink attaches provenance, drops out-of-area records and removes personal fields', () => {
  const { s, counts } = sink();
  s.well({ source_record_id: 'W1', latitude: 2, longitude: 2, well_depth_ft: 100, extra_json: { Owner_Name: 'Jane Doe', note: 'call 704-555-0100', Yield: 5 } }, prov('a.json'));
  s.well({ source_record_id: 'W2', latitude: 5, longitude: 5 }, prov('a.json'));
  s.well({ source_record_id: '', latitude: 2, longitude: 2 }, prov('a.json'));
  s.flush();
  assert.equal(counts.wells, 1);
  assert.equal(counts.out_of_area, 1);
  assert.equal(counts.records_rejected, 1);
  assert.equal(counts.personal_fields_removed, 1);
  const row = store.db.prepare("SELECT * FROM wells WHERE source_record_id='W1'").get() as Record<string, string>;
  assert.equal(row.acquisition_method, 'api');
  assert.equal(row.collection_day, '2026-12-04');
  assert.equal(row.county_assignment_method, 'point_in_polygon');
  assert.equal(row.county_confidence, 'high');
  assert.equal(row.field_sources_json, '{"well_depth_ft":"Total_Depth"}');
  assert.deepEqual(JSON.parse(row.extra_json), { Yield: 5 });
  assert.equal(row.raw_locator, '#1');
});

test('re-processing the same raw rows does not duplicate them', () => {
  for (let round = 0; round < 2; round++) {
    const { s } = sink();
    for (let i = 0; i < 3; i++) s.waterLevel({ well_source_record_id: 'W1', measured_at: `2020-01-0${i + 1}`, depth_to_water_ft: 10 + i }, prov('levels.json', 'record_county_field'));
    s.flush();
  }
  assert.equal(store.countRecords('water_levels', { run_id: 'r1' }), 3);
});

test('records a collector did not fetch itself are skipped as cache hits', () => {
  const { s, counts } = sink();
  s.well({ source_record_id: 'W9', latitude: 1, longitude: 1 }, prov('other.json', 'point_in_polygon', { fromRunCache: true, owner: 'c2|s2' }));
  s.flush();
  assert.equal(counts.cache_skipped, 1);
  assert.equal(store.countRecords('wells', { source_record_id: 'W9' }), 0);
});

test('the sink stops with BudgetExhausted when the approach share is used up', () => {
  let left = 2;
  const { s } = sink({ recordsLeft: () => left, onCounts: (d) => { left -= d.water_quality ?? 0; } });
  const add = (i: number) => s.waterQuality({ well_source_record_id: 'W1', characteristic: 'Nitrate', value: i }, prov('q.json', 'record_county_field'));
  add(1);
  add(2);
  assert.throws(() => add(3), BudgetExhausted);
});

test('the field vocabulary maps and classifies generic layers', () => {
  const fields = ['OBJECTID', 'well_id', 'Total_Depth', 'Casing_Depth', 'Well_Use', 'Well_Contractor', 'Address'].map((name) => ({ name }));
  const map = mapFields('wells', fields);
  assert.equal(map.well_depth_ft.name, 'Total_Depth');
  assert.equal(map.driller_name.name, 'Well_Contractor');
  assert.equal(isPersonalField('Address'), true);
  assert.equal(classify('Private Wells', fields).kind, 'wells');
  assert.equal(classify('Officer Traffic Stops', [{ name: 'OBJECTID' }, { name: 'Reason' }]).kind, 'not_relevant');
});
