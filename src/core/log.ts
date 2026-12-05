import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { Store } from '../store/db.ts';
import type { ScopedLogger } from './types.ts';
import { localDay } from './day.ts';

const LEVELS: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function scrub(text: string): string {
  let out = text;
  for (const secret of config.secretValues) out = out.split(secret).join('***');
  return out;
}

export interface LogScope {
  approach?: string;
  collectorId?: string;
  sourceId?: string;
}

export type LogListener = (e: LogScope & { level: string; event: string; msg: string; time: string }) => void;

/** Writes every event to log.jsonl and events at LOG_LEVEL or above to SQLite (06 §2). */
export class RunLogger {
  store: Store;
  runId: string;
  session: number;
  file: string;
  listener?: LogListener;

  constructor(store: Store, runId: string, runDir: string, session: number, listener?: LogListener) {
    this.store = store;
    this.runId = runId;
    this.session = session;
    fs.mkdirSync(runDir, { recursive: true });
    this.file = path.join(runDir, 'log.jsonl');
    this.listener = listener;
  }

  write(level: string, event: string, msg: string, scope: LogScope = {}, extra?: object): void {
    const time = new Date().toISOString();
    const clean = scrub(msg);
    const line = scrub(JSON.stringify({ time, level, runId: this.runId, session: this.session, ...scope, event, msg: clean, ...extra }));
    fs.appendFileSync(this.file, `${line}\n`);
    if ((LEVELS[level] ?? 0) >= (LEVELS[config.logLevel] ?? 20)) {
      this.store.addLog(this.runId, { time, level, ...scope, event, msg: clean });
      this.listener?.({ level, ...scope, event, msg: clean, time });
    }
  }

  scoped(scope: LogScope = {}): ScopedLogger {
    const log = (level: string) => (event: string, msg: string, extra?: object) => this.write(level, event, msg, scope, extra);
    return { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
  }
}

/** Server and CLI lifecycle, not tied to a run (06 §1). */
export function processLog(level: string, event: string, msg: string): void {
  try {
    const dir = path.join(config.dataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const time = new Date().toISOString();
    fs.appendFileSync(path.join(dir, `app-${localDay(new Date())}.jsonl`), `${scrub(JSON.stringify({ time, level, pid: process.pid, event, msg }))}\n`);
  } catch {
    // The process log is best effort; a full disk must not stop a run.
  }
}
