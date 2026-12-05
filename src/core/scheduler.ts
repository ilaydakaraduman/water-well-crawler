import type { Row, Store } from '../store/db.ts';
import type { BudgetManager } from './budget.ts';
import type { WorkItem } from './context.ts';
import type { Approach, ScopedLogger } from './types.ts';

export type ApproachStatus = 'pending' | 'running' | 'waiting_budget' | 'done' | 'truncated' | 'stopped';
export type ItemOutcome = 'done' | 'budget' | 'stopped';

export interface CoordinatorOptions {
  runId: string;
  store: Store;
  budget: BudgetManager;
  approaches: Approach[];
  maxWorkers: number;
  signal: AbortSignal;
  log: ScopedLogger;
  runItem: (item: WorkItem) => Promise<ItemOutcome>;
  onStatus: (approach: Approach, status: ApproachStatus) => void;
}

export const toWorkItem = (row: Row): WorkItem => ({
  id: row.id, runId: row.run_id, approach: row.approach, collectorId: row.collector_id, key: row.key, sourceId: row.source_id,
  discoveredSourceId: row.discovered_source_id ?? undefined, payload: JSON.parse(row.payload_json ?? '{}'),
  cursor: row.cursor_json ? JSON.parse(row.cursor_json) : undefined,
});

/**
 * Runs the approaches side by side (09 §6). Each approach has its own queue and as many active workers as its
 * request slots allow. An approach that used up its share waits until another approach finishes and leaves
 * budget behind; when nobody can give it more, it ends as truncated.
 */
export class Coordinator {
  o: CoordinatorOptions;
  status = new Map<Approach, ApproachStatus>();
  running = new Map<Approach, number>();
  private waiters: (() => void)[] = [];

  constructor(o: CoordinatorOptions) {
    this.o = o;
    for (const a of o.approaches) {
      this.status.set(a, 'pending');
      this.running.set(a, 0);
    }
  }

  private notify = () => {
    const waiting = this.waiters;
    this.waiters = [];
    for (const w of waiting) w();
  };

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.o.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.push(done);
      this.o.signal.addEventListener('abort', done, { once: true });
    });
  }

  private setStatus(a: Approach, s: ApproachStatus): void {
    if (this.status.get(a) === s) return;
    this.status.set(a, s);
    this.o.onStatus(a, s);
  }

  private isOver(a: Approach): boolean {
    const s = this.status.get(a);
    return s === 'done' || s === 'truncated';
  }

  /** Only the browser approach hands work to the others, so they can't finish while it is still working. */
  private canStillReceive(a: Approach): boolean {
    return a !== 'browser' && this.o.approaches.includes('browser') && !this.isOver('browser');
  }

  private pending(a: Approach): number {
    return (this.o.store.db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE run_id=? AND approach=? AND status='pending'")
      .get(this.o.runId, a) as { n: number }).n;
  }

  private finish(a: Approach, s: 'done' | 'truncated'): void {
    if (this.isOver(a)) return;
    this.setStatus(a, s);
    this.o.budget.finish(a);
    this.o.log.info('budget.redistributed', `${a} approach ${s}; its unused budget goes to the approaches still working`);
    this.notify();
  }

  private async worker(a: Approach, index: number): Promise<void> {
    const { o } = this;
    while (!o.signal.aborted) {
      if (this.isOver(a)) return;
      if (index >= o.budget.slots(a)) {
        await this.wait(1000);
        continue;
      }
      const exhausted = o.budget.exhausted(a);
      if (exhausted) {
        if (o.approaches.every((x) => x === a || this.isOver(x)) && this.running.get(a) === 0) {
          o.log.warn('limit.reached', `${a} approach used its ${exhausted} budget and no other approach has any left`);
          this.finish(a, 'truncated');
          return;
        }
        if (this.status.get(a) !== 'waiting_budget') o.log.info('budget.waiting', `${a} approach used its ${exhausted} share and waits for leftovers`);
        this.setStatus(a, 'waiting_budget');
        await this.wait(1000);
        continue;
      }
      const row = o.store.claimWorkItem(o.runId, a);
      if (!row) {
        if (this.running.get(a) === 0 && !this.canStillReceive(a) && this.pending(a) === 0) {
          this.finish(a, 'done');
          return;
        }
        await this.wait(500);
        continue;
      }
      this.setStatus(a, 'running');
      this.running.set(a, this.running.get(a)! + 1);
      try {
        await o.runItem(toWorkItem(row));
      } finally {
        this.running.set(a, this.running.get(a)! - 1);
        this.notify();
      }
    }
  }

  async run(): Promise<Map<Approach, ApproachStatus>> {
    const { o } = this;
    o.budget.on('change', this.notify);
    try {
      await Promise.all(o.approaches.flatMap((a) => Array.from({ length: o.maxWorkers }, (_, i) => this.worker(a, i))));
    } finally {
      o.budget.off('change', this.notify);
    }
    for (const a of o.approaches) if (!this.isOver(a)) this.setStatus(a, 'stopped');
    return this.status;
  }
}
