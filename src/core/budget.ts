import { EventEmitter } from 'node:events';
import type { Approach } from './types.ts';

export type BudgetKind = 'records' | 'downloads' | 'bytes';
const KINDS: BudgetKind[] = ['records', 'downloads', 'bytes'];
export type Amounts = Record<BudgetKind, number>;

export interface BudgetTotals extends Amounts {
  inflight: number;
}

/**
 * Splits the run budget equally between the selected approaches and hands unused budget from a finished
 * approach to the others (09 §6). No approach ever has less than its equal share.
 */
export class BudgetManager extends EventEmitter {
  approaches: Approach[];
  totals: BudgetTotals;
  share: Amounts;
  allowance = new Map<Approach, Amounts>();
  used = new Map<Approach, Amounts>();
  finished = new Set<Approach>();

  constructor(approaches: Approach[], totals: BudgetTotals, used: Partial<Record<Approach, Partial<Amounts>>> = {}) {
    super();
    this.setMaxListeners(0);
    this.approaches = approaches;
    this.totals = totals;
    const n = Math.max(approaches.length, 1);
    this.share = { records: Math.floor(totals.records / n), downloads: Math.floor(totals.downloads / n), bytes: Math.floor(totals.bytes / n) };
    for (const a of approaches) {
      this.allowance.set(a, { ...this.share });
      this.used.set(a, { records: used[a]?.records ?? 0, downloads: used[a]?.downloads ?? 0, bytes: used[a]?.bytes ?? 0 });
    }
  }

  left(a: Approach, kind: BudgetKind): number {
    const allowance = this.allowance.get(a);
    if (!allowance) return 0;
    return allowance[kind] - this.used.get(a)![kind];
  }

  /** The kind that is used up, if any. */
  exhausted(a: Approach): BudgetKind | undefined {
    return KINDS.find((k) => this.left(a, k) <= 0);
  }

  add(a: Approach, kind: BudgetKind, n: number): void {
    const used = this.used.get(a);
    if (!used || !n) return;
    used[kind] += n;
    this.emit('usage', a);
  }

  /** Request slots: the global in-flight limit split between the approaches still working. */
  slots(a: Approach): number {
    if (this.finished.has(a) || !this.allowance.has(a)) return 0;
    const active = this.approaches.filter((x) => !this.finished.has(x));
    const base = Math.floor(this.totals.inflight / active.length);
    const extra = this.totals.inflight % active.length;
    return Math.max(1, base + (active.indexOf(a) < extra ? 1 : 0));
  }

  /** Marks the approach finished and shares what it did not use equally among the others. */
  finish(a: Approach): void {
    if (this.finished.has(a) || !this.allowance.has(a)) return;
    this.finished.add(a);
    const active = this.approaches.filter((x) => !this.finished.has(x));
    const mine = this.allowance.get(a)!;
    const used = this.used.get(a)!;
    for (const kind of KINDS) {
      const leftover = Math.max(0, mine[kind] - used[kind]);
      mine[kind] = Math.min(mine[kind], used[kind]);
      if (!active.length || !leftover) continue;
      const each = Math.floor(leftover / active.length);
      for (const other of active) this.allowance.get(other)![kind] += each;
    }
    this.emit('change');
  }

  snapshot(): Record<string, { share: Amounts; received: Amounts; used: Amounts; slots: number; finished: boolean }> {
    const out: Record<string, { share: Amounts; received: Amounts; used: Amounts; slots: number; finished: boolean }> = {};
    for (const a of this.approaches) {
      const allowance = this.allowance.get(a)!;
      const received = Object.fromEntries(KINDS.map((k) => [k, Math.max(0, allowance[k] - this.share[k])])) as Amounts;
      out[a] = { share: { ...this.share }, received, used: { ...this.used.get(a)! }, slots: this.slots(a), finished: this.finished.has(a) };
    }
    return out;
  }
}
