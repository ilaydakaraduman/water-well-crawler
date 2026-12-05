import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { NATIONWIDE_HOSTS } from '../src/core/hosts.ts';

/**
 * 02 §6 rule 1: application code names only nationwide hosts. County and agency sources are found at run time.
 * Scans every source file, comments included, so examples in comments must use example.gov.
 */
const SRC = path.resolve('src');
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.(ts|js|html|css)$/.test(e.name) ? [path.join(dir, e.name)] : []));
const PATTERNS = [
  /https?:\/\/([a-z0-9.-]+)/gi, // any URL
  /['"`]((?:[a-z0-9-]+\.)+(?:gov|us|com|org|net|edu|io))['"`/:]/gi, // a host in a string literal
  /\b((?:[a-z0-9-]+\.)+(?:gov|us))\b/gi, // government-style names anywhere, comments included
];
const ALLOWED = (h: string) =>
  h in NATIONWIDE_HOSTS || /(^|\.)example\./.test(h) || /^[a-z]+\.(ts|js)$/.test(h) || h === '127.0.0.1' || /^\.+$/.test(h); // loopback server, "https://..." placeholders
// Place names and agency acronyms of the two validation counties: they may appear only in census data.
const PLACES = /\b(mecklenburg|wake county|charlotte|raleigh|ncdeq|ncdwr|ncdenr|meckgis|wakegov)\b/i;

test('source code names only nationwide hosts', () => {
  const found: string[] = [];
  for (const f of files(SRC)) {
    const text = fs.readFileSync(f, 'utf8');
    for (const re of PATTERNS) {
      for (const m of text.matchAll(re)) {
        const host = m[1].toLowerCase().replace(/\.$/, '');
        if (host.includes('.') && !ALLOWED(host)) found.push(`${path.relative(SRC, f)}: ${host}`);
      }
    }
  }
  assert.deepEqual(found, []);
});

test('no county or agency names outside the census county list', () => {
  const found = files(SRC)
    .filter((f) => !f.endsWith(path.join('geo', 'counties.ts')) && !f.includes(path.join('geo', 'data')))
    .filter((f) => PLACES.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(SRC, f));
  assert.deepEqual(found, []);
});

test('every nationwide host is documented with a purpose', () => {
  for (const [host, info] of Object.entries(NATIONWIDE_HOSTS)) assert.ok(info.purpose, host);
});

test('collectors have no side channels: no fs, fetch, process.env or playwright (02 §6 rule 7)', () => {
  const found = files(path.join(SRC, 'collectors'))
    .filter((f) => /from 'node:fs'|from 'playwright'|process\.env|(^|[^.\w])fetch\(/m.test(fs.readFileSync(f, 'utf8').replace(/page\.evaluate\([\s\S]*?\n\s*\}\)/g, '')))
    .map((f) => path.relative(SRC, f));
  assert.deepEqual(found, []);
});
