import type { DocumentInfo } from './documents.ts';
import type { FetchMeta } from './types.ts';

export interface CapturedJson {
  url: string;
  data: unknown;
  meta: FetchMeta;
}

/** A page whose navigations pass the same gates as HTTP requests (05 §7). Implemented in Phase 9. */
export interface GatedPage {
  goto(url: string): Promise<FetchMeta>;
  /** Saves the rendered HTML as a raw file. */
  snapshot(): Promise<FetchMeta>;
  /** JSON responses the page loaded itself since the last goto. */
  captured(): CapturedJson[];
  /** Fills a single-text-field public search form and submits it. */
  fillSearch(inputSelector: string, text: string): Promise<FetchMeta>;
  /** Clicks something that starts a download and stores the file as a document. */
  download(trigger: () => Promise<void>, info: DocumentInfo): Promise<FetchMeta | null>;
  evaluate<T>(fn: () => T): Promise<T>;
  url(): string;
  close(): Promise<void>;
}

export interface BrowserAccess {
  newPage(): Promise<GatedPage>;
}

export interface BrowserScope {
  collectorId: string;
  sourceId: string;
  owner: string;
  log: import('./types.ts').ScopedLogger;
  documents: import('./documents.ts').DocumentSink;
}

/** One browser per run, launched on first use and closed when the run ends. */
export interface BrowserEngine {
  access(scope: BrowserScope): BrowserAccess;
  close(): Promise<void>;
}
