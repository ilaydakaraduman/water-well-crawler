import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { Store } from '../store/db.ts';
import type { ScopedLogger } from './types.ts';

const LEVELS: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function scrub(text: string): string {
  let out = text;
  for (const secret of config.secretValues) out = out.split(secret).join('***');
  return out;
}

export type LogListener = (e: { level: string; sourceId?: string; event: string; msg: string; time: string }) => void;

/** Writes every event to log.jsonl and events at LOG_LEVEL or above to SQLite (06 §2). */
export class RunLogger {
  store: Store;
  runId: string;
  file: string;
  listener?: LogListener;

  constructor(store: Store, runId: string, runDir: string, listener?: LogListener) {
    this.store = store;
    this.runId = runId;
    fs.mkdirSync(runDir, { recursive: true });
    this.file = path.join(runDir, 'log.jsonl');
    this.listener = listener;
  }

  write(level: string, event: string, msg: string, sourceId?: string, extra?: object): void {
    const time = new Date().toISOString();
    const clean = scrub(msg);
    const line = scrub(JSON.stringify({ time, level, runId: this.runId, sourceId, event, msg: clean, ...extra }));
    fs.appendFileSync(this.file, `${line}\n`);
    if ((LEVELS[level] ?? 0) >= (LEVELS[config.logLevel] ?? 20)) {
      this.store.addLog(this.runId, time, level, sourceId, event, clean);
      this.listener?.({ level, sourceId, event, msg: clean, time });
    }
  }

  scoped(sourceId?: string): ScopedLogger {
    const log = (level: string) => (event: string, msg: string, extra?: object) => this.write(level, event, msg, sourceId, extra);
    return { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
  }
}
