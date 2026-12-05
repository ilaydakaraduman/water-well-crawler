import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostPolicy } from '../src/core/hosts.ts';
import type { DiscoveryContext } from '../src/core/runner.ts';
import { prohibitionSnippet, waterHits, type DiscoveryState } from '../src/discovery/shared.ts';
import { seeds } from '../src/discovery/sites.ts';

test('terms wording that forbids automated access is detected, ordinary wording is not', () => {
  assert.ok(prohibitionSnippet('<p>Use of automated tools to scrape this site is strictly prohibited.</p>'));
  assert.ok(prohibitionSnippet('You may not use any robot, spider or other automatic device.'));
  assert.equal(prohibitionSnippet('We may not be able to answer every request. Data is provided as is.'), null);
  assert.equal(prohibitionSnippet('Our robots.txt file lists paths. Privacy: we use cookies.'), null);
});

test('water words are counted in titles', () => {
  assert.equal(waterHits('Private Wells and Groundwater Levels'), 2);
  assert.equal(waterHits('Officer Traffic Stops'), 0);
});

test('seed URLs are classified from their shape without fetching', () => {
  const ctx = { options: { seedUrls: ['https://gis.example.org/arcgis/rest/services/Wells/FeatureServer/0', 'https://data.example.org/wells.csv', 'https://records.example.org/WebLink/Browse.aspx', 'https://www.example.org/wells'] }, log: { warn() {} }, hosts: new HostPolicy() } as unknown as DiscoveryContext;
  const s = { ctx, found: new Map(), stateDomains: new Map() } as unknown as DiscoveryState;
  seeds(s);
  const kinds = [...s.found.values()].map((f) => [f.kind, f.approach, f.termsDecision]);
  assert.deepEqual(kinds, [['arcgis_service', 'api', 'seed'], ['seed_file', 'download', 'seed'], ['document_archive', 'browser', 'seed'], ['seed_page', 'browser', 'seed']]);
});
