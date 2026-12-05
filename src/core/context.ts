import type { RecordSink } from '../store/sink.ts';
import type { DocumentSink } from './documents.ts';
import type { PoliteHttp } from './http.ts';
import type { Approach, CountyRef, DataKind, DiscoveredSource, ScopedLogger } from './types.ts';
import type { BrowserAccess } from './browser.ts';

/** One unit of persisted work (02 §3). The payload carries what the collector needs. */
export interface WorkItem {
  id: number;
  runId: string;
  approach: Approach;
  collectorId: string;
  key: string;
  sourceId: string;
  discoveredSourceId?: string;
  payload: Record<string, any>;
  cursor?: Record<string, any>;
}

export interface PlannedItem {
  key: string;
  sourceId: string;
  payload: Record<string, any> & { sourceName: string; publisher?: string };
}

export interface Collector {
  id: string;
  approach: Approach;
  name: string;
  dataKinds: DataKind[];
  /** National collectors only: work items created for every run. */
  plan?(county: CountyRef): PlannedItem[];
  /** Processes one work item. Saves cursors through ctx.checkpoint() and honours ctx.signal. */
  run(item: WorkItem, ctx: CollectorContext): Promise<{ notes?: string[] } | void>;
}

export interface HandOff {
  key: string;
  sourceId: string;
  payload: Record<string, any> & { sourceName: string; publisher?: string };
  /** A new source found while collecting (e.g. an ArcGIS service linked from a government page). */
  discovered?: DiscoveredSource;
}

export interface ProgressReporter {
  phase(label: string): void;
  total(n: number | null): void;
  tick(n?: number): void;
}

export interface CollectorContext {
  run: { id: string; collectionDay: string; startedAt: string };
  county: CountyRef;
  approach: Approach;
  collector: { id: string; name: string };
  source: { id: string; name: string; publisher?: string };
  signal: AbortSignal;
  http: PoliteHttp;
  browser?: BrowserAccess;
  records: RecordSink;
  documents: DocumentSink;
  handOff(approach: Approach, collectorId: string, item: HandOff): void;
  checkpoint(cursor: Record<string, any>): void;
  geo: { inCounty(lat: number, lon: number): boolean | undefined };
  /** The discovered source behind this item, with its evidence (site level, sitemap pages, ...). */
  discovered?: Record<string, any>;
  progress: ProgressReporter;
  log: ScopedLogger;
}
