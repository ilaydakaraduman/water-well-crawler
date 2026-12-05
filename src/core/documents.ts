import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Store } from '../store/db.ts';
import type { RecordSink } from '../store/sink.ts';
import type { BudgetManager } from './budget.ts';
import { extensionFor, sourceKey } from './http.ts';
import { BudgetExhausted, type Approach, type CountyAssignment, type FetchMeta } from './types.ts';

export interface DocumentInfo {
  kind: 'driller_report' | 'well_log' | 'geophysical_log' | 'map' | 'data_file' | 'other';
  title?: string;
  linkText?: string;
  foundOnUrl?: string;
  archivePath?: string;
  archiveMetadata?: Record<string, unknown>;
  wellSourceRecordId?: string;
  originalFilename?: string;
  mayContainPersonalInfo?: boolean;
  county: { method: CountyAssignment; detail: string };
  rawLocator?: string;
}

/** Stores original files and writes their `documents` rows. Each new file counts against the download budget. */
export class DocumentSink {
  store: Store;
  sink: RecordSink;
  runId: string;
  runDir: string;
  approach: Approach;
  sourceId: string;
  owner: string;
  budget: BudgetManager;
  onCounts: (delta: Record<string, number>) => void;

  constructor(o: { store: Store; sink: RecordSink; runId: string; runDir: string; approach: Approach; sourceId: string; owner: string; budget: BudgetManager; onCounts: (d: Record<string, number>) => void }) {
    this.store = o.store;
    this.sink = o.sink;
    this.runId = o.runId;
    this.runDir = o.runDir;
    this.approach = o.approach;
    this.sourceId = o.sourceId;
    this.owner = o.owner;
    this.budget = o.budget;
    this.onCounts = o.onCounts;
  }

  private known(sha256: string): boolean {
    return this.store.countRecords('documents', { run_id: this.runId, source_id: this.sourceId, sha256 }) > 0;
  }

  private take(): void {
    if (this.budget.left(this.approach, 'downloads') <= 0) throw new BudgetExhausted('downloads');
    this.budget.add(this.approach, 'downloads', 1);
    this.onCounts({ downloads: 1 });
  }

  private write(meta: FetchMeta, bytes: number, info: DocumentInfo): string {
    const name = info.originalFilename ?? (decodeURIComponent(new URL(meta.url).pathname.split('/').pop() ?? '') || undefined);
    this.sink.document({
      url: meta.url, original_filename: name, content_type: meta.contentType, bytes, sha256: meta.sha256, path: meta.rawRef,
      kind: info.kind, title: info.title, link_text: info.linkText, found_on_url: info.foundOnUrl, archive_path: info.archivePath,
      archive_metadata_json: info.archiveMetadata, well_source_record_id: info.wellSourceRecordId,
      may_contain_personal_info: info.mayContainPersonalInfo || info.kind === 'driller_report' ? 1 : 0,
    }, { meta, rawLocator: info.rawLocator ?? 'file', fieldSources: { title: info.title ? 'link or page title' : '' }, county: info.county });
    return meta.sha256;
  }

  /** Registers a file already saved as a raw response (an HTTP download) without copying it. */
  register(meta: FetchMeta, info: DocumentInfo): string {
    if (meta.fromRunCache && meta.owner !== this.owner) return meta.sha256;
    if (this.known(meta.sha256)) return meta.sha256;
    this.take();
    const size = fs.statSync(path.join(this.runDir, meta.rawRef)).size;
    return this.write(meta, size, info);
  }

  /** Stores bytes received some other way (a browser download) under documents/. */
  storeBytes(bytes: Buffer, url: string, contentType: string | undefined, info: DocumentInfo): FetchMeta {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const rawRef = path.join('documents', this.approach, sourceKey(this.sourceId), `${sha256}.${extensionFor(contentType, url)}`).replace(/\\/g, '/');
    const meta: FetchMeta = { url, requestedAt: new Date().toISOString(), status: 200, contentType, rawRef, sha256, fromRunCache: false, owner: this.owner, via: 'browser_download' };
    if (this.known(sha256)) return meta;
    this.take();
    const absolute = path.join(this.runDir, rawRef);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, bytes);
    this.write(meta, bytes.length, info);
    return meta;
  }
}
