import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { config } from '../config.ts';

function parts(date: Date, timeZone: string): Record<string, string> {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  return Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
}

/** The local calendar day a run started on (03 §1). */
export function localDay(date: Date, timeZone = config.timezone): string {
  const p = parts(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Local start time plus a random suffix, e.g. 20261204143005-1a2b3c4d. */
export function newRunId(date: Date, timeZone = config.timezone): string {
  const p = parts(date, timeZone);
  return `${p.year}${p.month}${p.day}${p.hour}${p.minute}${p.second}-${randomUUID().slice(0, 8)}`;
}

export const runDirFor = (day: string, runId: string) => path.join(config.dataDir, 'runs', day, runId);

export const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
