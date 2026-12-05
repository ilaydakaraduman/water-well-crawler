import type { DocumentInfo, DocumentSink } from './documents.ts';
import type { PoliteHttp } from './http.ts';
import type { FetchMeta, ScopedLogger } from './types.ts';

export interface CapturedJson {
  url: string;
  data: unknown;
  meta: FetchMeta;
}

/** A page whose navigations pass the same gates as HTTP requests (05 §7–8). */
export interface GatedPage {
  /** Navigates and saves the rendered HTML. `landing` makes a password field count as a login wall. */
  goto(url: string, opts?: { landing?: boolean }): Promise<FetchMeta>;
  /** JSON responses the page loaded itself since the last navigation. */
  captured(): CapturedJson[];
  /** Fills a public single-text-field search form and submits it; returns the results page. */
  fillSearch(inputSelector: string, text: string): Promise<FetchMeta | null>;
  /** Runs something that starts a download and stores the file as a document. */
  download(trigger: () => Promise<unknown>, info: DocumentInfo): Promise<FetchMeta | null>;
  evaluate<T, A = undefined>(fn: (arg: A) => T, arg?: A): Promise<T>;
  click(selector: string): Promise<void>;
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
  log: ScopedLogger;
  documents: DocumentSink;
  http: PoliteHttp;
}

/** One browser per run, launched on first use and closed when the run ends. */
export interface BrowserEngine {
  access(scope: BrowserScope): BrowserAccess;
  close(): Promise<void>;
}
